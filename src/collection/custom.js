const { fail } = require('../administration/common');
const { MessageFlags, EmbedBuilder } = require('discord.js');
const { number, time } = require('../arcade/format');

const safe = value => String(value ?? '')
  .replace(/[\p{Cf}\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/gu, '')
  .replace(/\s+/g, ' ')
  .trim()
  .replace(/([\\`*_~|<>\[\]])/g, '\\$1')
  .replace(/^(#{1,3}|-#|[-+])(?=\s|$)/, '\\$1')
  .replace(/^([0-9]+)\.(?=\s|$)/, '$1\\.') || '—';
const label = card => `**${safe(card.name)}** · \`${card.id}\``;
const pools = { anime: 'Anime', game: 'Games' };

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS card_preferences(guild TEXT,user TEXT,card TEXT,note TEXT,favorite INTEGER DEFAULT 0,points INTEGER DEFAULT 0,PRIMARY KEY(guild,user,card));
    CREATE TABLE IF NOT EXISTS card_series_filter(guild TEXT,user TEXT,series TEXT COLLATE NOCASE,PRIMARY KEY(guild,user,series));
    CREATE TABLE IF NOT EXISTS card_allowance(guild TEXT,user TEXT,day INTEGER,PRIMARY KEY(guild,user))`);
}
function register(data) {
  for (const [name, label] of [
    ['detail', 'Show character information'],
    ['note', 'Set or clear a note on an owned character'],
    ['favorite', 'Toggle a favorite character'],
  ]) {
    data.addSubcommand((s) => {
      s.setName(name)
        .setDescription(label)
        .addStringOption((o) =>
          o.setName('id').setDescription('Character ID').setRequired(true).setMaxLength(32),
        );
      if (name === 'note')
        s.addStringOption((o) =>
          o.setName('text').setDescription('Collection note (omit to clear)').setMaxLength(250),
        );
      return s;
    });
  }
  data
    .addSubcommand((s) =>
      s
        .setName('favorites')
        .setDescription('Show your favorite characters')
        .addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)),
    )
    .addSubcommand((s) =>
      s
        .setName('series')
        .setDescription('Hide or restore a series in your rolls')
        .addStringOption((o) =>
          o.setName('name').setDescription('Series name, omit to list hidden series').setMaxLength(64),
        ),
    )
    .addSubcommand((s) => s.setName('daily').setDescription('Collect the daily five-gem allowance'))
    .addSubcommand((s) =>
      s
        .setName('leaders')
        .setDescription('View top collections or gem balances')
        .addStringOption((o) =>
          o
            .setName('by')
            .setDescription('Ranking')
            .addChoices({ name: 'Collection size', value: 'owned' }, { name: 'Gems', value: 'gems' }),
        ),
    );
}
const quiet = (content) => ({ content, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
function binder(i, c, action) {
  const db = c.db, viewer = i.user.id;
  const who = action === 'view' ? i.options.getUser('member')?.id || viewer : viewer;
  const [title, table, hint] = {
    view: ['Character binder', 'card_owners', 'Use \`/collection roll\` and claim a character.'],
    favorites: ['Favorites', 'card_preferences', 'Use \`/collection favorite\` with a character ID.'],
    wishes: ['Wishlist', 'card_wishes', 'Find a character with \`/collection find\`, then use \`/collection wish\`.'],
  }[action];
  const page = i.options.getInteger('page') || 1;
  const filter = `FROM ${table} t JOIN cards c ON c.guild IN ('',t.guild) AND c.id=t.card
    LEFT JOIN card_owners o ON o.guild=t.guild AND o.card=t.card
    LEFT JOIN card_preferences p ON p.guild=t.guild AND p.user=? AND p.card=t.card
    WHERE t.guild=? AND t.user=?${action === 'favorites' ? ' AND t.favorite=1' : ''}`;
  const args = [viewer, i.guildId, who];
  const count = db.prepare(`SELECT COUNT(*) AS n ${filter}`).get(...args).n;
  const pages = Math.max(1, Math.ceil(count / 10));
  const heading = `**${title}**${who === viewer ? '' : ` · <@${who}>`} · ${number(count)} characters`;
  if (!count) return quiet(`${heading}\n${who === viewer ? hint : 'This member has no claimed characters.'}`);
  if (page > pages) return quiet(`${heading}\nLast page · \`/collection ${action} page:${pages}\``);
  const rows = db.prepare(`SELECT c.*, o.user AS owner, p.favorite, p.points ${filter} ORDER BY c.name,c.id LIMIT 10 OFFSET ?`)
    .all(...args, (page - 1) * 10);
  const lines = rows.map(r => {
    const status = action === 'view' ? (r.owner === viewer && r.points ? ` · ${number(r.points)} keys` : '') :
      ` · ${r.owner === viewer ? 'Owned' : r.owner ? `<@${r.owner}>` : 'Unclaimed'}`;
    return `${r.favorite && action !== 'favorites' ? '★ ' : ''}${label(r)}${status}\n${safe(r.series)}`;
  });
  const next = page < pages ? ` · Next page: ${page + 1}` : '';
  const embed = new EmbedBuilder().setColor(c.config.client.color).setDescription(lines.join('\n\n'))
    .setFooter({ text: `Page ${page}/${pages}${next} · /collection detail with an ID` });
  return { ...quiet(heading), embeds: [embed] };
}
function extra(i, c, a, now) {
  const db = c.db,
    g = i.guildId,
    u = i.user.id;
  if (['view', 'favorites', 'wishes'].includes(a)) return binder(i, c, a);
  if (a === 'leaders') {
    const gems = i.options.getString('by') === 'gems';
    const rows = gems
      ? db
          .prepare(
            'SELECT user,gems AS n FROM card_players WHERE guild=? AND gems>0 ORDER BY n DESC,user LIMIT 10',
          )
          .all(g)
      : db
          .prepare(
            'SELECT user,COUNT(*) AS n FROM card_owners WHERE guild=? GROUP BY user ORDER BY n DESC,user LIMIT 10',
          )
          .all(g);
    return quiet(
      rows
          .map((r, k) => k + 1 + '. <@' + r.user + '> · ' + number(r.n) + (gems ? ' gems' : ' characters'))
        .join('\n') || 'No entries.',
    );
  }
  if (a === 'daily') {
    const day = Math.floor(now / 86400000);
    const change = db
      .prepare(
        'INSERT INTO card_allowance VALUES(?,?,?) ON CONFLICT(guild,user) DO UPDATE SET day=excluded.day WHERE day<excluded.day',
      )
      .run(g, u, day);
    const next = time((day + 1) * 86400000);
    if (!change.changes) fail(`Daily gems have already been collected. Next allowance ${next}.`);
    db.prepare(
      'INSERT INTO card_players(guild,user,gems) VALUES(?,?,5) ON CONFLICT(guild,user) DO UPDATE SET gems=gems+5',
    ).run(g, u);
    const gems = db.prepare('SELECT gems FROM card_players WHERE guild=? AND user=?').get(g, u).gems;
    return quiet(`Collected 5 gems. Balance · ${number(gems)} gems · Next allowance ${next}.`);
  }
  if (a === 'series') {
    const input = i.options.getString('name')?.trim();
    if (!input) {
      const rows = db
        .prepare('SELECT series FROM card_series_filter WHERE guild=? AND user=? ORDER BY series')
        .all(g, u);
      return quiet(
        rows
          .map((r) => safe(r.series))
          .join('\n')
          .slice(0, 1950) || 'No hidden series.',
      );
    }
    if (
      db.prepare('DELETE FROM card_series_filter WHERE guild=? AND user=? AND series=?').run(g, u, input)
        .changes
    )
      return quiet('Series restored to your rolls.');
    const found = db
      .prepare("SELECT series FROM cards WHERE guild IN ('',?) AND series=? COLLATE NOCASE LIMIT 1")
      .get(g, input);
    if (!found) fail('Unknown series.');
    db.prepare('INSERT INTO card_series_filter VALUES(?,?,?)').run(g, u, found.series);
    return quiet('Series hidden in your rolls.');
  }
  if (!['detail', 'note', 'favorite'].includes(a)) return null;
  const id = i.options.getString('id', true).toLowerCase();
  const card = db.prepare("SELECT * FROM cards WHERE guild IN ('',?) AND id=?").get(g, id);
  if (!card) fail('Unknown character.');
  const owner = db.prepare('SELECT user FROM card_owners WHERE guild=? AND card=?').get(g, id)?.user;
  if (a === 'favorite') {
    db.prepare(
      'INSERT INTO card_preferences(guild,user,card,favorite) VALUES(?,?,?,1) ON CONFLICT(guild,user,card) DO UPDATE SET favorite=1-favorite',
    ).run(g, u, id);
    const on = db
      .prepare('SELECT favorite FROM card_preferences WHERE guild=? AND user=? AND card=?')
      .get(g, u, id).favorite;
    return quiet(`${on ? '★ Added to favorites.' : 'Removed from favorites.'} ${label(card)}\n\`/collection favorites\``);
  }
  if (a === 'note') {
    if (owner !== u) fail('Choose a character you own.');
    db.prepare(
      'INSERT INTO card_preferences(guild,user,card,note) VALUES(?,?,?,?) ON CONFLICT(guild,user,card) DO UPDATE SET note=excluded.note',
    ).run(g, u, id, i.options.getString('text'));
    return quiet('Collection note saved.');
  }
  const prefs =
    owner &&
    db
      .prepare('SELECT note,points FROM card_preferences WHERE guild=? AND user=? AND card=?')
      .get(g, owner, id);
  const wishes = db.prepare('SELECT COUNT(*) AS n FROM card_wishes WHERE guild=? AND card=?').get(g, id).n;
  const embed = new EmbedBuilder()
    .setColor(c.config.client.color)
    .setAuthor({ name: `${pools[card.pool]} · ${id}` })
    .setTitle(safe(card.name))
    .setDescription(safe(card.series))
    .addFields(
      { name: 'Owner', value: owner ? '<@' + owner + '>' : 'Unclaimed · Watch for this card in rolls.' },
      { name: 'Wishlists', value: number(wishes), inline: true },
      { name: 'Keys', value: number(prefs?.points || 0), inline: true },
    );
  if (prefs?.note) embed.addFields({ name: 'Owner’s note', value: safe(prefs.note) });
  return { embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } };
}
function duplicate(db, g, u, card) {
  db.prepare(
    'INSERT INTO card_preferences(guild,user,card,points) VALUES(?,?,?,1) ON CONFLICT(guild,user,card) DO UPDATE SET points=points+1',
  ).run(g, u, card);
  db.prepare('UPDATE card_players SET gems=gems+1 WHERE guild=? AND user=?').run(g, u);
}
module.exports = { init, register, extra, duplicate, label, safe, pools };

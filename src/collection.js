const { randomInt } = require('node:crypto');
const {
  SlashCommandBuilder,
  EmbedBuilder,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits: P,
} = require('discord.js');
const { fail } = require('./administration/common');
const builtin = require('./collection/cards.json');
const custom = require('./collection/custom');
const { number, time, bar, publicCard } = require('./arcade/format');
function init(db) {
  custom.init(db);
  db.exec(`CREATE TABLE IF NOT EXISTS cards (guild TEXT,id TEXT,name TEXT,series TEXT,pool TEXT,PRIMARY KEY(guild,id));
    CREATE TABLE IF NOT EXISTS card_artwork(guild TEXT,card TEXT,format TEXT,image BLOB NOT NULL,PRIMARY KEY(guild,card));
    CREATE TABLE IF NOT EXISTS card_owners (guild TEXT,card TEXT,user TEXT,PRIMARY KEY(guild,card));
    CREATE TABLE IF NOT EXISTS card_wishes (guild TEXT,user TEXT,card TEXT,PRIMARY KEY(guild,user,card));
    CREATE TABLE IF NOT EXISTS card_players (guild TEXT,user TEXT,rolls INTEGER DEFAULT 0,reset INTEGER DEFAULT 0,claim_at INTEGER DEFAULT 0,gems INTEGER DEFAULT 0,PRIMARY KEY(guild,user));
    CREATE TABLE IF NOT EXISTS card_upgrades (guild TEXT,user TEXT,extra_rolls INTEGER DEFAULT 0,PRIMARY KEY(guild,user));
    CREATE TABLE IF NOT EXISTS card_command_receipts (guild TEXT,interaction TEXT,user TEXT,channel TEXT,action TEXT,reply TEXT,created INTEGER,PRIMARY KEY(guild,interaction));
    CREATE INDEX IF NOT EXISTS card_receipt_age ON card_command_receipts(created);
    CREATE TABLE IF NOT EXISTS card_offers (id TEXT PRIMARY KEY,guild TEXT,channel TEXT,user TEXT,kind TEXT,card TEXT,wanted TEXT,recipient TEXT,expires INTEGER)`);
  const add = db.prepare("INSERT INTO cards VALUES('',?,?,?,?) ON CONFLICT DO NOTHING");
  for (const card of builtin) add.run(...card);
}
const options = new SlashCommandBuilder()
  .setName('collection')
  .setDescription('Roll, claim, collect and trade characters');
const textOption = (sub, name, description, max = 64) =>
  sub.addStringOption((o) => o.setName(name).setDescription(description).setRequired(true).setMaxLength(max));
options.addSubcommand((s) =>
  s
    .setName('roll')
    .setDescription('Roll a character for this channel')
    .addStringOption((o) =>
      o
        .setName('pool')
        .setDescription('Character pool')
        .addChoices({ name: 'Anime', value: 'anime' }, { name: 'Games', value: 'game' }),
    ),
);
for (const [name, description] of [
  ['view', 'Show a collection'],
  ['wishes', 'View your wishlist'],
  ['profile', 'View roll and claim timers'],
]) {
  options.addSubcommand((s) => {
    s.setName(name).setDescription(description);
    if (name === 'view') s.addUserOption((o) => o.setName('member').setDescription('Collection owner'));
    if (name !== 'profile')
      s.addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1));
    return s;
  });
}
for (const [name, description] of [
  ['find', 'Find a character by name or series'],
  ['wish', 'Toggle a character on your wishlist'],
  ['release', 'Release a character for 10 gems'],
]) {
  options.addSubcommand((s) =>
    textOption(
      s.setName(name).setDescription(description),
      name === 'find' ? 'search' : 'id',
      name === 'find' ? 'Search text' : 'Character ID',
    ),
  );
}
options
  .addSubcommand((s) => {
    s.setName('trade')
      .setDescription('Offer a character swap to another member')
      .addUserOption((o) => o.setName('member').setDescription('Trade partner').setRequired(true));
    textOption(s, 'give', 'ID of the character you own');
    return textOption(s, 'receive', 'ID of the character you want');
  })
  .addSubcommand((s) => {
    s.setName('add').setDescription('Add a server character (Manage Server)');
    textOption(s, 'id', 'Short unique ID', 32);
    textOption(s, 'name', 'Display name');
    textOption(s, 'series', 'Series');
    return s.addStringOption((o) =>
      o
        .setName('pool')
        .setDescription('Pool')
        .setRequired(true)
        .addChoices({ name: 'Anime', value: 'anime' }, { name: 'Games', value: 'game' }),
    );
  });
options.addSubcommand((s) =>
  s.setName('upgrade').setDescription('Spend 20 gems for one extra roll per hour, up to five upgrades'),
);
options.addSubcommand((s) =>
  s
    .setName('artwork')
    .setDescription('Set or remove server artwork on a character (Manage Server)')
    .addStringOption((o) => o.setName('id').setDescription('Character ID').setRequired(true).setMaxLength(32))
    .addAttachmentOption((o) =>
      o.setName('image').setDescription('Image up to 1 MiB. Omit to remove artwork.'),
    ),
);
custom.register(options);
function rollLimit(db, guild, user) {
  const upgrade = db
    .prepare('SELECT extra_rolls FROM card_upgrades WHERE guild=? AND user=?')
    .get(guild, user);
  return 10 + (upgrade?.extra_rolls ?? 0);
}
function atomic(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (e) {
    db.exec('ROLLBACK');
    throw e;
  }
}
function player(db, g, u) {
  db.prepare('INSERT OR IGNORE INTO card_players(guild,user) VALUES(?,?)').run(g, u);
  return db.prepare('SELECT * FROM card_players WHERE guild=? AND user=?').get(g, u);
}
function card(db, g, id) {
  return db.prepare("SELECT * FROM cards WHERE guild IN ('',?) AND id=?").get(g, id);
}
function owner(db, g, id) {
  return db.prepare('SELECT user FROM card_owners WHERE guild=? AND card=?').get(g, id)?.user;
}
const quote = (t) => ({ content: t, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
const button = (id, label, style = ButtonStyle.Primary) =>
  new ButtonBuilder().setCustomId(id).setLabel(label).setStyle(style);
function offer(db, i, type, candidate, wanted, recipient, expiry) {
  db.prepare('INSERT INTO card_offers VALUES(?,?,?,?,?,?,?,?,?)').run(
    i.id,
    i.guildId,
    i.channelId,
    i.user.id,
    type,
    candidate,
    wanted,
    recipient,
    expiry,
  );
}
function checkPost(i) {
  if (!i.memberPermissions?.has(i.channel?.isThread?.() ? P.SendMessagesInThreads : P.SendMessages))
    fail('You need permission to post here.');
}
function roll(i, c, now) {
  checkPost(i);
  const db = c.db,
    g = i.guildId,
    u = i.user.id,
    pool = i.options.getString('pool');
  const p = player(db, g, u);
  const rolls = p.reset > now ? p.rolls : 0;
  const limit = rollLimit(db, g, u);
  if (rolls >= limit) fail(`More rolls <t:${Math.ceil(p.reset / 1000)}:R>.`);
  const reset = p.reset > now ? p.reset : now + 3600000;
  const filter =
    " FROM cards WHERE guild IN ('',?) AND (? IS NULL OR pool=?) AND series NOT IN (SELECT series FROM card_series_filter WHERE guild=? AND user=?)";
  const args = [g, pool, pool, g, u];
  const count = db.prepare('SELECT COUNT(*) AS n' + filter).get(...args).n;
  if (!count) fail('All series in this pool are hidden. Restore one with /collection series.');
  const picked = db
    .prepare('SELECT *' + filter + ' ORDER BY id LIMIT 1 OFFSET ?')
    .get(...args, randomInt(count));
  db.prepare('UPDATE card_players SET rolls=?,reset=? WHERE guild=? AND user=?').run(rolls + 1, reset, g, u);
  const owned = owner(db, g, picked.id);
  const remaining = limit - rolls - 1;
  // Each eligible card is equally likely. Color reflects the size of this filtered draw.
  const color = count >= 100 ? 0xd69a24 : count >= 30 ? 0x9a62db : count >= 10 ? 0x4385db : 0x228574;
  const embed = new EmbedBuilder()
    .setColor(color)
    .setAuthor({ name: `${custom.pools[picked.pool]} · 1 in ${number(count)} chance this roll` })
    .setTitle(custom.safe(picked.name))
    .setDescription(`${custom.safe(picked.series)} · \`${picked.id}\``)
    .addFields(
      { name: 'Collection', value: owned ? `Owned by <@${owned}>` : `**Available to claim** · Ends ${time(now + 120000)}` },
      { name: 'Rolls', value: `<@${u}> · ${remaining}/${limit} left · Resets ${time(reset)}` },
    );
  if (owned === u) {
    custom.duplicate(db, g, u, picked.id);
    embed.addFields({ name: 'Duplicate', value: '+1 character key · +1 gem' });
  }
  const result = { embeds: [embed], artworkCard: picked.id, allowedMentions: { parse: [] } };
  if (owned) return result;
  offer(db, i, 'claim', picked.id, null, null, now + 120000);
  return {
    ...result,
    components: [new ActionRowBuilder().addComponents(button('collect:claim:' + i.id, 'Claim'))],
  };
}
function respond(i, c) {
  const db = c.db,
    g = i.guildId,
    u = i.user.id,
    a = i.options.getSubcommand(),
    now = Date.now();
  if (a === 'roll') return roll(i, c, now);
  const result = custom.extra(i, c, a, now);
  if (result) {
    if (a === 'detail')
      result.files = withArtwork(db, g, i.options.getString('id', true).toLowerCase(), result.embeds[0]);
    return result;
  }
  const id = i.options.getString('id')?.toLowerCase();
  if (a === 'add') {
    if (!i.memberPermissions.has(P.ManageGuild)) fail('Manage Server is required.');
    if (!/^[a-z0-9_-]{1,32}$/.test(id) || card(db, g, id))
      fail('Choose an unused ID made of letters, numbers, hyphens or underscores.');
    db.prepare('INSERT INTO cards VALUES(?,?,?,?,?)').run(
      g,
      id,
      i.options.getString('name'),
      i.options.getString('series'),
      i.options.getString('pool'),
    );
    return quote(`Added ${id}.`);
  }
  if (a === 'find') {
    const q = i.options.getString('search', true);
    const rows = db
      .prepare(
        "SELECT * FROM cards WHERE guild IN ('',?) AND (instr(lower(name),lower(?)) OR instr(lower(series),lower(?)) OR id=?) ORDER BY name LIMIT 12",
      )
      .all(g, q, q, q);
    if (!rows.length) return quote('No matching characters. Search by name, series or character ID.');
    return { ...quote('**Character search** · Use an ID with \`/collection detail\` or \`/collection wish\`.'),
      embeds: [{ color: 0x4385db, description: rows.map(r => `${custom.label(r)} · ${custom.safe(r.series)}`).join('\n') }] };
  }
  const p = player(db, g, u);
  const limit = rollLimit(db, g, u);
  if (a === 'upgrade') {
    if (limit >= 15) fail('All five roll upgrades are unlocked.');
    if (p.gems < 20) fail('A roll upgrade costs 20 gems. Release owned characters to earn gems.');
    db.prepare('UPDATE card_players SET gems=gems-20 WHERE guild=? AND user=?').run(g, u);
    db.prepare(
      'INSERT INTO card_upgrades VALUES(?,?,1) ON CONFLICT(guild,user) DO UPDATE SET extra_rolls=extra_rolls+1',
    ).run(g, u);
    return quote(`Hourly roll limit increased to ${limit + 1}. · −20 gems · ${number(p.gems - 20)} gems left`);
  }
  if (a === 'profile') {
    const available = p.reset <= now ? limit : limit - p.rolls;
    const upgrade = limit === 15 ? 'All roll upgrades unlocked.' : p.gems >= 20 ? 'Unlock +1 hourly roll with \`/collection upgrade\` for 20 gems.' :
      `${20 - p.gems} more gems for +1 hourly roll · \`/collection daily\``;
    return quote([`**Collection** · ${number(p.gems)} gems`,
      `${bar(available, limit)} ${available}/${limit} rolls${p.reset > now ? ` · Resets ${time(p.reset)}` : ' · Ready'}`,
      `Next claim · ${p.claim_at <= now ? 'Ready' : time(p.claim_at)}`, upgrade].join('\n'));
  }
  if (a === 'trade') {
    checkPost(i);
    const target = i.options.getUser('member', true);
    const give = i.options.getString('give').toLowerCase(),
      receive = i.options.getString('receive').toLowerCase();
    if (
      target.id === u ||
      target.bot ||
      !i.options.getMember('member') ||
      owner(db, g, give) !== u ||
      owner(db, g, receive) !== target.id
    )
      fail('Choose another member and one character currently owned by each player.');
    offer(db, i, 'trade', give, receive, target.id, now + 300000);
    return {
      content: `<@${target.id}>, review this trade from <@${u}>. Offer ends ${time(now + 300000)}.`,
      embeds: [{ color: 0x4385db, title: 'Character trade', fields: [
        { name: 'You give', value: custom.label(card(db, g, receive)) },
        { name: 'You receive', value: custom.label(card(db, g, give)) },
      ], footer: { text: 'Accepting swaps both characters immediately.' } }],
      allowedMentions: { parse: [], users: [target.id] },
      components: [
        new ActionRowBuilder().addComponents(
          button('collect:trade:' + i.id, 'Accept trade'),
          button('collect:decline:' + i.id, 'Decline', ButtonStyle.Secondary),
        ),
      ],
    };
  }
  const character = card(db, g, id);
  if (!character) fail('Unknown character. Use /collection find.');
  if (a === 'wish') {
    if (db.prepare('DELETE FROM card_wishes WHERE guild=? AND user=? AND card=?').run(g, u, id).changes)
      return quote(`Removed from wishlist. ${custom.label(character)}`);
    db.prepare('INSERT INTO card_wishes VALUES(?,?,?)').run(g, u, id);
    return quote(`Added to wishlist. ${custom.label(character)} · \`/collection wishes\``);
  }
  if (a !== 'release') fail('Unknown collection action.');
  if (owner(db, g, id) !== u) fail('You do not own this character.');
  db.prepare('DELETE FROM card_owners WHERE guild=? AND card=? AND user=?').run(g, id, u);
  db.prepare('UPDATE card_players SET gems=gems+10 WHERE guild=? AND user=?').run(g, u);
  return quote(`Released ${custom.label(character)} · +10 gems · ${number(p.gems + 10)} gems total`);
}
function apply(db, g, channel, u, id, action, now) {
  const o = db.prepare('SELECT * FROM card_offers WHERE guild=? AND channel=? AND id=?').get(g, channel, id);
  if (!o || o.expires <= now) fail('This offer has expired or has already been used.');
  if (o.kind === 'trade' && o.recipient !== u) fail('Only the trade partner can answer.');
  if (action !== o.kind && !(action === 'decline' && o.kind === 'trade')) fail('Invalid offer.');
  let text;
  if (action === 'claim') {
    if (owner(db, g, o.card)) fail('Someone has already claimed this character.');
    const next = player(db, g, u).claim_at;
    if (next > now) fail(`Your claim is on cooldown. Next claim ${time(next)}.`);
    db.prepare('INSERT INTO card_owners VALUES(?,?,?)').run(g, o.card, u);
    db.prepare('UPDATE card_players SET claim_at=? WHERE guild=? AND user=?').run(now + 3600000, g, u);
    text = `<@${u}> claimed ${custom.label(card(db, g, o.card))}.`;
  } else if (action === 'trade') {
    if (owner(db, g, o.card) !== o.user || owner(db, g, o.wanted) !== u)
      fail('Ownership changed since this trade was offered.');
    const set = db.prepare('UPDATE card_owners SET user=? WHERE guild=? AND card=?');
    set.run(u, g, o.card);
    set.run(o.user, g, o.wanted);
    text = `**Trade completed.**\n<@${u}> received ${custom.label(card(db, g, o.card))}.\n<@${o.user}> received ${custom.label(card(db, g, o.wanted))}.`;
  } else text = 'Trade declined. Both players kept their characters.';
  db.prepare('DELETE FROM card_offers WHERE id=?').run(id);
  return text;
}
async function component(i, c) {
  if (!i.customId.startsWith('collect:')) return false;
  const [, action, id] = i.customId.split(':');
  checkPost(i);
  const content = atomic(c.db, () => {
    const receiptAction = `component:${action}:${id}`;
    const stored = i.id && c.db.prepare('SELECT * FROM card_command_receipts WHERE guild=? AND interaction=?').get(i.guildId, i.id);
    if (stored) {
      if (stored.user !== i.user.id || stored.channel !== i.channelId || stored.action !== receiptAction)
        fail('This command ID has already been used.');
      return JSON.parse(stored.reply);
    }
    const reply = apply(c.db, i.guildId, i.channelId, i.user.id, id, action, Date.now());
    if (i.id) c.db.prepare('INSERT INTO card_command_receipts VALUES(?,?,?,?,?,?,?)')
      .run(i.guildId, i.id, i.user.id, i.channelId, receiptAction, JSON.stringify(reply), Date.now());
    return reply;
  });
  const embeds = [];
  if (action === 'claim' && i.message?.embeds?.[0]) {
    // Keep existing artwork and roll details, replacing the now-obsolete claim timer.
    const embed = EmbedBuilder.from(i.message.embeds[0]);
    const att = i.message.attachments?.find?.(a => typeof a?.name === 'string' && a.name.startsWith('character.'));
    if (att) embed.setImage('attachment://' + att.name);
    const fields = (embed.data.fields || []).filter(field => field.name !== 'Collection');
    embed.setFields({ name: 'Collection', value: `Claimed by <@${i.user.id}>` }, ...fields);
    embeds.push(embed);
  }
  await i.update({ content, embeds, components: [], allowedMentions: { parse: [] } });
  return true;
}
function withArtwork(db, g, id, embed) {
  const row = db.prepare('SELECT format,image FROM card_artwork WHERE guild=? AND card=?').get(g, id);
  if (!row) return [];
  const name = 'character.' + row.format;
  embed.setImage('attachment://' + name);
  return [{ attachment: Buffer.from(row.image), name }];
}
const mutations = new Set(['roll', 'trade', 'add', 'release', 'wish', 'note', 'favorite', 'daily', 'upgrade', 'series']);
function commandReply(i, c) {
  const { db } = c;
  const action = i.options.getSubcommand();
  // Replayed public replies still require current channel access.
  if (action === 'roll' || action === 'trade') checkPost(i);
  if (action === 'add' && !i.memberPermissions?.has(P.ManageGuild)) fail('Manage Server is required.');
  const result = atomic(db, () => {
    if (!mutations.has(action) || (action === 'series' && !i.options.getString('name'))) return respond(i, c);
    const stored = db.prepare('SELECT * FROM card_command_receipts WHERE guild=? AND interaction=?').get(i.guildId, i.id);
    if (stored) {
      if (stored.user !== i.user.id || stored.channel !== i.channelId || stored.action !== action)
        fail('This command ID has already been used.');
      return JSON.parse(stored.reply);
    }
    const reply = JSON.stringify(respond(i, c));
    db.prepare('INSERT INTO card_command_receipts VALUES(?,?,?,?,?,?,?)')
      .run(i.guildId, i.id, i.user.id, i.channelId, action, reply, Date.now());
    return JSON.parse(reply);
  });
  if (!result.artworkCard) return result;
  const { artworkCard, ...reply } = result;
  const embed = new EmbedBuilder(reply.embeds[0]);
  reply.files = withArtwork(db, i.guildId, artworkCard, embed);
  reply.embeds = [embed];
  return reply;
}
async function artwork(i, c) {
  if (!i.memberPermissions.has(P.ManageGuild)) fail('Manage Server is required.');
  const id = i.options.getString('id', true).toLowerCase(),
    db = c.db,
    g = i.guildId;
  if (!card(db, g, id)) fail('Unknown character.');
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const file = i.options.getAttachment('image');
  if (!file) {
    db.prepare('DELETE FROM card_artwork WHERE guild=? AND card=?').run(g, id);
    return i.editReply('Character artwork removed.');
  }
  const { bytes, format } = await require('./attachments').readImage(file, 1);
  atomic(db, () => {
    const used = db
      .prepare('SELECT COALESCE(SUM(length(image)),0) AS n FROM card_artwork WHERE guild=? AND card<>?')
      .get(g, id).n;
    if (used + bytes.length > 50 * 1024 * 1024)
      fail('This server’s character artwork exceeds 50 MiB. Remove an image first.');
    db.prepare(
      'INSERT INTO card_artwork VALUES(?,?,?,?) ON CONFLICT(guild,card) DO UPDATE SET format=excluded.format,image=excluded.image',
    ).run(g, id, format, bytes);
  });
  return i.editReply('Character artwork saved.');
}
module.exports = {
  init,
  component,
  apply,
  atomic,
  commands: [
    {
      data: options,
      async execute(i, c) {
        if (i.options.getSubcommand() === 'artwork') return artwork(i, c);
        const result = commandReply(i, c);
        await i.reply(result.flags === MessageFlags.Ephemeral ? result : publicCard(result, i.appPermissions));
      },
    },
  ],
  tick(client, c, now) {
    c.db.prepare('DELETE FROM card_offers WHERE expires<=?').run(now);
    c.db.prepare('DELETE FROM card_command_receipts WHERE created<?').run(now - 86400000);
  },
};

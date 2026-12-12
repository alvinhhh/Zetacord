const {
  SlashCommandBuilder,
  PermissionFlagsBits: P,
  MessageFlags,
  EmbedBuilder,
  ChannelType,
} = require('discord.js');
const { createHash } = require('node:crypto');
const { entries, createReader, validate, kinds } = require('./feeds/providers');
const { channel, permitted, fail } = require('./administration/common');
const { clean, clip, number, relative, when, panel } = require('./engagement/display');

const providers = {
  rss: 'RSS', podcast: 'Podcast', youtube: 'YouTube', reddit: 'Reddit', steam: 'Steam',
  twitch: 'Twitch', kick: 'Kick', x: 'X', instagram: 'Instagram', tiktok: 'TikTok', bluesky: 'Bluesky',
};
const quiet = content => ({ content, allowedMentions: { parse: [] } });

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS feed_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
    account TEXT NOT NULL, seen TEXT NOT NULL, next_check INTEGER NOT NULL, error TEXT,
    UNIQUE(guild,channel,kind,account)
  )`);
  db.exec('CREATE INDEX IF NOT EXISTS feed_subscriptions_due ON feed_subscriptions(guild,next_check,id)');
}
const data = new SlashCommandBuilder()
  .setName('feed')
  .setDescription('Manage social alerts')
  .setDefaultMemberPermissions(P.ManageGuild)
  .addSubcommand((s) =>
    s
      .setName('add')
      .setDescription('Subscribe a channel to new posts or live streams')
      .addStringOption((o) =>
        o
          .setName('provider')
          .setDescription('Source')
          .setRequired(true)
          .addChoices(...kinds.map((k) => ({ name: k, value: k }))),
      )
      .addStringOption((o) =>
        o
          .setName('account')
          .setDescription('Account, channel ID, app ID or configured feed alias')
          .setMaxLength(253)
          .setRequired(true),
      )
      .addChannelOption((o) =>
        o
          .setName('channel')
          .setDescription('Post alerts here')
          .setRequired(true)
          .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('list')
      .setDescription('List subscriptions and delivery issues')
      .addIntegerOption((o) => o.setName('page').setDescription('Page').setMinValue(1)),
  )
  .addSubcommand((s) =>
    s
      .setName('remove')
      .setDescription('Remove a subscription')
      .addIntegerOption((o) => o.setName('id').setDescription('Subscription ID').setRequired(true)),
  );
function usable(list) {
  return list
    .filter(p => {
      if (!p?.id || p.id === 'undefined' || p.id.length >= 1000 || typeof p.url !== 'string' ||
          !/^https?:\/\//i.test(p.url) || p.url.length > 2000) return false;
      const url = URL.parse(p.url);
      return url && !url.username && !url.password;
    })
    .slice(0, 50);
}

function feedText(value, limit) {
  // Only show text from feed markup. A linked title always points to the
  // validated entry URL, independently of links embedded in the summary.
  const plain = String(value || '').slice(0, 1600).replace(/<[^<>]{1,1000}>/g, ' ')
    .replace(/&(?:nbsp|amp|quot|apos|#39);/gi, entity => ({
      '&nbsp;': ' ', '&amp;': '&', '&quot;': '"', '&apos;': "'", '&#39;': "'",
    })[entity.toLowerCase()]);
  return clean(plain, limit);
}

function postEmbed(row, post, context) {
  const provider = providers[row.kind] || 'Feed';
  const live = ['twitch', 'kick'].includes(row.kind);
  const social = ['bluesky', 'x', 'instagram'].includes(row.kind);
  const color = context.config?.client?.color;
  const author = clip(`${provider} · ${row.account}`, 256);
  const title = live ? 'Live now' : social ? `New ${provider} post` : row.kind === 'podcast' ? 'New episode' : 'New post';
  const embed = new EmbedBuilder()
    .setColor(/^#[0-9a-f]{6}$/i.test(color) ? color : 0x5865f2)
    .setAuthor({ name: author })
    .setTitle(social ? title : feedText(post.title, 256) || title)
    .setURL(post.url)
    .setFooter({ text: `${live ? 'Live · ' : ''}${new URL(post.url).hostname}` });
  const summary = feedText(social ? post.title : post.summary, social ? 700 : 320);
  const details = [];
  if (summary && summary !== embed.data.title) details.push(summary);
  if (Number.isSafeInteger(post.published) && post.published >= 0) details.push(`Published ${when(post.published)}`);
  if (details.length) embed.setDescription(details.join('\n\n'));
  return embed;
}
async function execute(i, c) {
  permitted(i, c, P.ManageGuild);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const g = i.guildId;
  const action = i.options.getSubcommand();
  if (action === 'list') {
    const page = i.options.getInteger('page') || 1;
    const total = c.db.prepare('SELECT COUNT(*) AS n FROM feed_subscriptions WHERE guild=?').get(g).n;
    const pages = Math.ceil(total / 5);
    if (!total) return i.editReply(quiet('No subscriptions yet. Use `/feed add` with a source and a channel.'));
    if (page > pages) return i.editReply(quiet(`No subscriptions on page ${number(page)}. Choose a page from 1 to ${number(pages)}.`));
    const rows = c.db
      .prepare('SELECT * FROM feed_subscriptions WHERE guild=? ORDER BY id LIMIT 5 OFFSET ?')
      .all(g, (page - 1) * 5);
    const fields = rows.map(r => ({
      name: `#${r.id} · ${providers[r.kind] || 'Feed'}`,
      value: `${clean(r.account, 510)} → <#${r.channel}>\n${r.error ? 'Delivery failed · Retry' : 'Next check'} ${r.next_check > Date.now() ? relative(r.next_check) : 'due now'}`,
    }));
    return i.editReply(panel(c, `Feed subscriptions · Page ${page}/${pages}`, 'Use the subscription ID with `/feed remove`.', fields));
  }
  if (action === 'remove') {
    const removed = c.db
      .prepare('DELETE FROM feed_subscriptions WHERE guild=? AND id=?')
      .run(g, i.options.getInteger('id', true));
    return i.editReply(quiet(removed.changes ? `Removed subscription #${i.options.getInteger('id', true)}.` :
      'Subscription not found. Check the ID with `/feed list`.'));
  }
  const kind = i.options.getString('provider', true);
  const account = i.options.getString('account', true).trim();
  const dest = await channel(i, c, i.options.getChannel('channel', true).id);
  try {
    validate(kind, account, c.config);
  } catch (e) {
    fail(e.message);
  }
  let posts;
  try {
    posts = usable(await entries(kind, account, c.config));
  } catch (e) {
    fail(
      e.message.startsWith('Configure ')
        ? e.message
        : 'Could not read this feed. Check its identifier and provider access.',
    );
  }
  const nextCheck = Date.now() + 180000;
  const inserted = c.db
    .prepare(
      'INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    )
    .run(g, dest.id, kind, account, JSON.stringify(posts.map((p) => p.id)), nextCheck);
  await i.editReply(quiet(
    inserted.changes
      ? `Added subscription #${inserted.lastInsertRowid} · ${providers[kind]} · ${clean(account)}\nOnly new posts will appear in <#${dest.id}>. First check ${relative(nextCheck)}.`
      : `<#${dest.id}> already follows this source. See \`/feed list\` for delivery status.`,
  ));
}

async function deliver(row, c, now, read = entries) {
  const posts = usable(await read(row.kind, row.account, c.config));
  const ids = new Set(JSON.parse(row.seen));
  const dest = c.client.guilds.cache.get(row.guild)?.channels.cache.get(row.channel);
  if (!dest?.isSendable()) throw new Error('Channel unavailable');
  for (const post of posts.reverse()) {
    if (ids.has(post.id)) continue;
    // A removed subscription must stop even if a provider request was in flight.
    if (
      !c.db
        .prepare(
          'SELECT 1 FROM feed_subscriptions WHERE id=? AND guild=? AND account=? AND kind=? AND channel=?',
        )
        .get(row.id, row.guild, row.account, row.kind, row.channel)
    )
      return;
    const nonce = createHash('sha256')
      .update([row.guild, row.channel, row.kind, row.account, post.id].join('/'))
      .digest('hex')
      .slice(0, 24);
    await dest.send({
      nonce,
      enforceNonce: true,
      allowedMentions: { parse: [] },
      embeds: [postEmbed(row, post, c)],
    });
    ids.add(post.id);
    c.db
      .prepare('UPDATE feed_subscriptions SET seen=? WHERE id=?')
      .run(JSON.stringify([...ids].slice(-512)), row.id);
  }
  c.db.prepare('UPDATE feed_subscriptions SET next_check=?,error=NULL WHERE id=?').run(now + 180000, row.id);
}
const readers = new WeakMap();
async function tick(client, c, now) {
  const due = c.db
    .prepare(
      'SELECT * FROM feed_subscriptions WHERE guild=? AND next_check<=? ORDER BY next_check,id LIMIT 4',
    )
    .all(c.config.server.id, now);
  if (!due.length) return;
  let read = readers.get(c);
  if (!read) readers.set(c, read = createReader());
  const sources = new Map();
  const sharedRead = (kind, account, config) => {
    const key = JSON.stringify([kind, account]);
    if (!sources.has(key)) sources.set(key, read(kind, account, config));
    return sources.get(key);
  };
  await Promise.all(
    due.map(async (row) => {
      try {
        await deliver(row, c, now, sharedRead);
      } catch {
        c.db
          .prepare(
            "UPDATE feed_subscriptions SET next_check=?,error='Delivery failed. Retry scheduled.' WHERE id=?",
          )
          .run(now + 300000, row.id);
      }
    }),
  );
}
module.exports = { init, tick, commands: [{ data, execute }], deliver };

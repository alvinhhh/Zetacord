const {
  SlashCommandBuilder,
  PermissionFlagsBits: P,
  MessageFlags,
  EmbedBuilder,
  ChannelType,
} = require('discord.js');
const { createHash } = require('node:crypto');
const { entries, validate, kinds } = require('./feeds/providers');
const { channel, permitted, fail } = require('./administration/common');

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS feed_subscriptions (
    id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL,
    account TEXT NOT NULL, seen TEXT NOT NULL, next_check INTEGER NOT NULL, error TEXT,
    UNIQUE(guild,channel,kind,account)
  )`);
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
    .filter(
      (p) =>
        p.id &&
        p.id !== 'undefined' &&
        p.id.length < 1000 &&
        /^https?:\/\//i.test(p.url) &&
        p.url.length <= 2000,
    )
    .slice(0, 50);
}
async function execute(i, c) {
  permitted(i, c, P.ManageGuild);
  await i.deferReply({ flags: MessageFlags.Ephemeral });
  const g = i.guildId;
  const action = i.options.getSubcommand();
  if (action === 'list') {
    const page = i.options.getInteger('page') || 1;
    const rows = c.db
      .prepare('SELECT * FROM feed_subscriptions WHERE guild=? ORDER BY id LIMIT 5 OFFSET ?')
      .all(g, (page - 1) * 5);
    return i.editReply(
      rows
        .map((r) => `#${r.id} · ${r.kind} · ${r.account} → <#${r.channel}>${r.error ? ' · ' + r.error : ''}`)
        .join('\n') || 'No subscriptions on this page.',
    );
  }
  if (action === 'remove') {
    const removed = c.db
      .prepare('DELETE FROM feed_subscriptions WHERE guild=? AND id=?')
      .run(g, i.options.getInteger('id', true));
    return i.editReply(removed.changes ? 'Subscription removed.' : 'Subscription not found.');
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
  const inserted = c.db
    .prepare(
      'INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check) VALUES(?,?,?,?,?,?) ON CONFLICT DO NOTHING',
    )
    .run(g, dest.id, kind, account, JSON.stringify(posts.map((p) => p.id)), Date.now() + 180000);
  await i.editReply(
    inserted.changes
      ? `Subscription #${inserted.lastInsertRowid} added. New posts will appear in <#${dest.id}>.`
      : 'This channel already follows that source.',
  );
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
      embeds: [
        new EmbedBuilder()
          .setAuthor({ name: (row.kind + ' · ' + row.account).slice(0, 256) })
          .setTitle((post.title || 'New post').slice(0, 256))
          .setURL(post.url),
      ],
    });
    ids.add(post.id);
    c.db
      .prepare('UPDATE feed_subscriptions SET seen=? WHERE id=?')
      .run(JSON.stringify([...ids].slice(-512)), row.id);
  }
  c.db.prepare('UPDATE feed_subscriptions SET next_check=?,error=NULL WHERE id=?').run(now + 180000, row.id);
}
async function tick(client, c, now) {
  const due = c.db
    .prepare(
      'SELECT * FROM feed_subscriptions WHERE guild=? AND next_check<=? ORDER BY next_check,id LIMIT 4',
    )
    .all(c.config.server.id, now);
  await Promise.all(
    due.map(async (row) => {
      try {
        await deliver(row, c, now);
      } catch {
        c.db
          .prepare(
            "UPDATE feed_subscriptions SET next_check=?,error='Delivery failed; retry scheduled' WHERE id=?",
          )
          .run(now + 300000, row.id);
      }
    }),
  );
}
module.exports = { init, tick, commands: [{ data, execute }], deliver };

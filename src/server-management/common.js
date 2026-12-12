'use strict';

const { PermissionFlagsBits: P, ChannelType, MessageFlags } = require('discord.js');
const { selfRole } = require('../administration/common');

const locks = new WeakMap();
function serial(db, key, work) {
  let map = locks.get(db);
  if (!map) locks.set(db, map = new Map());
  const previous = map.get(key) || Promise.resolve();
  const next = previous.catch(() => {}).then(work);
  map.set(key, next);
  return next.finally(() => { if (map.get(key) === next) map.delete(key); });
}
function fail(message) { const error = new Error(message); error.expose = true; throw error; }
function scoped(guild, ctx) { return Boolean(guild?.id && guild.id === ctx.config.server?.id); }
function has(member, permission) { return Boolean(member?.permissions?.has(permission)); }
async function me(guild) { return guild.members.fetchMe ? guild.members.fetchMe({ force: true }) : guild.members.me; }
async function staff(interaction, ctx, roles = false) {
  if (!scoped(interaction.guild, ctx)) fail('Use this command in the configured server.');
  const actor = await interaction.guild.members.fetch({ user: interaction.user.id, force: true });
  if (!has(actor, P.ManageGuild) || (roles && !has(actor, P.ManageRoles))) {
    fail(roles ? 'Manage Server and Manage Roles are required.' : 'Manage Server is required.');
  }
  return actor;
}
async function reply(interaction, content) {
  const body = typeof content === 'string' ? { content } : content;
  const payload = { ...body, allowedMentions: { parse: [] } };
  return interaction.deferred || interaction.replied ? interaction.editReply(payload) : interaction.reply({ ...payload, flags: MessageFlags.Ephemeral });
}
const textTypes = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
function publicChannel(channel, guild, voice = false) {
  if (!channel || channel.guildId !== guild.id || channel.nsfw ||
      !(voice ? [ChannelType.GuildVoice, ChannelType.GuildStageVoice] : textTypes).includes(channel.type)) return false;
  const bits = voice ? [P.ViewChannel, P.Connect] : [P.ViewChannel, P.ReadMessageHistory];
  if (!channel.permissionsFor(guild.roles.everyone)?.has(bits)) return false;
  const mask = bits.reduce((a, b) => a | b, 0n);
  return ![...(channel.permissionOverwrites?.cache?.values() || [])].some(o => (o.deny.bitfield & mask) !== 0n);
}
async function targetChannel(guild, id, { actor, privateOnly = false, publicOnly = false } = {}) {
  const channel = await guild.channels.fetch(id, { force: true });
  if (!channel || channel.guildId !== guild.id || !textTypes.includes(channel.type)) fail('Select a text channel in this server.');
  if (actor && !channel.permissionsFor(actor)?.has([P.ViewChannel, P.ManageChannels])) fail('You need View Channel and Manage Channels in the selected channel.');
  if (!channel.permissionsFor(await me(guild))?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks])) fail('Zetacord needs View Channel, Send Messages and Embed Links in the selected channel.');
  if (privateOnly && channel.permissionsFor(guild.roles.everyone)?.has(P.ViewChannel)) fail('Select a private staff channel where @everyone cannot view messages.');
  if (publicOnly && !publicChannel(channel, guild)) fail('Choose a public text channel with no age restriction. Everyone needs View Channel and Read Message History.');
  return channel;
}
async function safeRole(guild, ctx, id, actor) {
  if (!id || [guild.id, ctx.config.role?.member, ctx.config.role?.muted, ctx.config.role?.support].includes(id)) fail('That role is reserved.');
  const bot = await me(guild);
  await guild.roles.fetch(id, { force: true });
  // Reuse the shared privileged-permission and channel-overwrite checks for arbitrary configured roles.
  const role = await selfRole(guild, { ...ctx, config: { ...ctx.config, role: { ...ctx.config.role, smCandidate: id } } }, 'smCandidate');
  if (actor && actor.id !== guild.ownerId && actor.roles.highest.comparePositionTo(role) <= 0) fail('Select a role below your highest role.');
  if (actor && !has(actor, P.Administrator) && (role.permissions.bitfield & ~actor.permissions.bitfield) !== 0n) fail('You cannot configure permissions that you do not have.');
  const channels = await guild.channels.fetch();
  for (const channel of channels.values()) {
    const base = channel.permissionsFor(guild.roles.everyone);
    const candidate = channel.permissionsFor(role);
    if (candidate?.has(P.ViewChannel) && (!base?.has(P.ViewChannel) ||
        (candidate.has(P.ReadMessageHistory) && !base?.has(P.ReadMessageHistory)) ||
        ([ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(channel.type) && candidate.has(P.Connect) && !base?.has(P.Connect)))) {
      fail('Self-service roles cannot unlock restricted channels.');
    }
    const allow = channel?.permissionOverwrites?.cache?.get(id)?.allow?.bitfield || 0n;
    const sensitive = P.ViewChannel | P.ReadMessageHistory | P.Connect;
    if ((allow & sensitive) !== 0n) {
      if ([...channel.permissionOverwrites.cache.values()].some(overwrite => (overwrite.deny.bitfield & allow & sensitive) !== 0n)) {
        fail('Self-service roles cannot override restricted channel access.');
      }
      const everyone = channel.permissionsFor(guild.roles.everyone);
      for (const bit of [P.ViewChannel, P.ReadMessageHistory, P.Connect]) {
        if ((allow & bit) !== 0n && !everyone?.has(bit)) fail('Self-service roles cannot unlock restricted channels.');
      }
    }
  }
  if (!has(bot, P.ManageRoles)) fail('The bot needs Manage Roles.');
  return role;
}
async function mutableMember(guild, id) {
  const member = await guild.members.fetch({ user: id, force: true });
  const bot = await me(guild);
  if (!member || member.user.bot || member.id === guild.ownerId || bot.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
    fail('The bot cannot manage that member. Ask staff to check the role order.');
  }
  if (member.pending) fail('Complete membership screening before choosing roles.');
  return member;
}
function key(value) { if (!/^[a-z0-9][a-z0-9_-]{0,29}$/.test(value || '')) fail('Start the menu name with a lowercase letter or digit. Use up to 30 lowercase letters, digits, underscores or hyphens.'); return value; }
function roleIds(value) {
  const ids = [...new Set((value || '').trim().split(/[\s,]+/).filter(Boolean))];
  if (ids.length > 10 || ids.some(id => !/^\d{17,20}$/.test(id))) fail('Use up to ten numeric role IDs, separated by spaces or commas.');
  return ids;
}
function emojiKey(emoji) { return emoji?.id || emoji?.name || ''; }
function emoji(value) {
  if (!value) return null;
  const match = /^<a?:\w+:(\d{17,20})>$/.exec(value);
  if (match) return match[1];
  if (/^\d{17,20}$/.test(value)) return value;
  if (value.length > 40 || [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(value)].length !== 1 ||
      !/\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value)) fail('Use a Unicode emoji or a custom emoji from this server.');
  return value;
}
function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS sm_menus (guild TEXT NOT NULL, name TEXT NOT NULL, channel TEXT NOT NULL,
      title TEXT NOT NULL, mode TEXT NOT NULL, transport TEXT NOT NULL, message TEXT, PRIMARY KEY(guild,name));
    CREATE TABLE IF NOT EXISTS sm_menu_limits (guild TEXT NOT NULL, name TEXT NOT NULL,
      max_selections INTEGER NOT NULL CHECK(max_selections BETWEEN 1 AND 20), PRIMARY KEY(guild,name));
    CREATE TABLE IF NOT EXISTS sm_options (guild TEXT NOT NULL, menu TEXT NOT NULL, role TEXT NOT NULL,
      label TEXT NOT NULL, emoji TEXT, required TEXT NOT NULL, excluded TEXT NOT NULL, joinable INTEGER NOT NULL,
      PRIMARY KEY(guild,menu,role));
    CREATE TABLE IF NOT EXISTS sm_autoroles (guild TEXT NOT NULL, role TEXT NOT NULL, delay_ms INTEGER NOT NULL, PRIMARY KEY(guild,role));
    CREATE TABLE IF NOT EXISTS sm_rolejobs (guild TEXT NOT NULL, member TEXT NOT NULL, role TEXT NOT NULL,
      joined INTEGER NOT NULL, due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(guild,member,role));
    CREATE TABLE IF NOT EXISTS sm_feeds (guild TEXT PRIMARY KEY, channel TEXT NOT NULL, kinds TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS sm_feed_queue (id INTEGER PRIMARY KEY AUTOINCREMENT, guild TEXT NOT NULL, body TEXT NOT NULL,
      due INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS sm_invite_state (guild TEXT PRIMARY KEY, healthy INTEGER NOT NULL, updated INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS sm_invites (guild TEXT NOT NULL, code TEXT NOT NULL, uses INTEGER NOT NULL,
      inviter TEXT, PRIMARY KEY(guild,code));
    CREATE TABLE IF NOT EXISTS sm_invite_results (guild TEXT NOT NULL, member TEXT NOT NULL, joined INTEGER NOT NULL,
      status TEXT NOT NULL, code TEXT, inviter TEXT, reason TEXT NOT NULL, created INTEGER NOT NULL,
      PRIMARY KEY(guild,member,joined));
    CREATE TABLE IF NOT EXISTS sm_series (guild TEXT NOT NULL, day TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL,
      PRIMARY KEY(guild,day,metric));
    CREATE TABLE IF NOT EXISTS sm_totals (guild TEXT NOT NULL, metric TEXT NOT NULL, value REAL NOT NULL, PRIMARY KEY(guild,metric));
    CREATE TABLE IF NOT EXISTS sm_voice_sessions (guild TEXT NOT NULL, member TEXT NOT NULL, channel TEXT NOT NULL,
      started INTEGER NOT NULL, PRIMARY KEY(guild,member));
    CREATE TABLE IF NOT EXISTS sm_milestones (guild TEXT NOT NULL, metric TEXT NOT NULL, threshold INTEGER NOT NULL,
      channel TEXT NOT NULL, announced INTEGER NOT NULL DEFAULT 0, due INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild,metric,threshold));
    CREATE INDEX IF NOT EXISTS sm_jobs_due ON sm_rolejobs(guild,due);
    CREATE INDEX IF NOT EXISTS sm_feed_due ON sm_feed_queue(guild,due);
  `);
  initActivitySeen(db);
}

function initActivitySeen(db) {
  // BLOB affinity preserves compact INTEGER keys and arbitrary legacy text keys.
  const table = name => `CREATE TABLE ${name} (guild TEXT NOT NULL, event BLOB NOT NULL,
    created INTEGER NOT NULL, PRIMARY KEY(guild,event)) WITHOUT ROWID`;
  const canonical = value => `typeof(${value})='text' AND length(${value}) BETWEEN 25 AND 27
    AND ${value} GLOB 'message:[1-9]*' AND substr(${value},9) NOT GLOB '*[^0-9]*'
    AND CAST(CAST(substr(${value},9) AS INTEGER) AS TEXT)=substr(${value},9)`;
  db.exec('SAVEPOINT sm_activity_schema');
  try {
    const columns = db.prepare('PRAGMA table_info(sm_activity_seen)').all();
    if (!columns.length) db.exec(table('sm_activity_seen'));
    else if (columns.find(column => column.name === 'event')?.type === 'TEXT') {
      db.exec(`${table('sm_activity_seen_compact')};
        INSERT INTO sm_activity_seen_compact SELECT guild,
          CASE WHEN ${canonical('event')} THEN CAST(substr(event,9) AS INTEGER) ELSE event END, created
          FROM sm_activity_seen;
        DROP TABLE sm_activity_seen;
        ALTER TABLE sm_activity_seen_compact RENAME TO sm_activity_seen;`);
    }
    db.exec(`CREATE INDEX IF NOT EXISTS sm_activity_seen_created ON sm_activity_seen(guild,created);
      CREATE TRIGGER IF NOT EXISTS sm_activity_seen_text BEFORE INSERT ON sm_activity_seen
      WHEN ${canonical('NEW.event')} AND EXISTS (
        SELECT 1 FROM sm_activity_seen WHERE guild=NEW.guild AND event=CAST(substr(NEW.event,9) AS INTEGER))
      BEGIN SELECT RAISE(IGNORE); END;
      CREATE TRIGGER IF NOT EXISTS sm_activity_seen_integer BEFORE INSERT ON sm_activity_seen
      WHEN typeof(NEW.event)='integer' AND EXISTS (
        SELECT 1 FROM sm_activity_seen WHERE guild=NEW.guild AND event='message:'||NEW.event)
      BEGIN SELECT RAISE(IGNORE); END;
      RELEASE sm_activity_schema;`);
  } catch (error) {
    db.exec('ROLLBACK TO sm_activity_schema; RELEASE sm_activity_schema');
    throw error;
  }
}

module.exports = { P, ChannelType, serial, fail, scoped, has, me, staff, reply, publicChannel, targetChannel,
  safeRole, mutableMember, key, roleIds, emojiKey, emoji, init };

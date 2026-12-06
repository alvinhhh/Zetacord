'use strict';

const C = require('./common');
const kinds = ['member', 'audit', 'channel', 'role', 'message'];
function enqueue(guild, ctx, kind, body, now = Date.now()) {
  if (!C.scoped(guild, ctx)) return;
  const feed = ctx.db.prepare('SELECT * FROM sm_feeds WHERE guild=?').get(guild.id);
  if (!feed || !JSON.parse(feed.kinds).includes(kind)) return;
  // Cap offline delivery volume. Bodies contain only event types and identifiers, never content.
  if (ctx.db.prepare('SELECT count(*) AS n FROM sm_feed_queue WHERE guild=?').get(guild.id).n >= 1000) return;
  ctx.db.prepare('INSERT INTO sm_feed_queue(guild,body,due) VALUES(?,?,?)').run(guild.id, body.slice(0, 1700), now);
}
async function configure(interaction, ctx) {
  const actor = await C.staff(interaction, ctx);
  const guild = interaction.guild;
  if (interaction.options.getSubcommand() === 'off') {
    ctx.db.prepare('DELETE FROM sm_feeds WHERE guild=?').run(guild.id);
    ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=?').run(guild.id);
    return 'Event feed disabled. Pending events discarded.';
  }
  const channel = interaction.options.getChannel('channel', true);
  await C.targetChannel(guild, channel.id, { actor, privateOnly: true });
  const selected = [...new Set((interaction.options.getString('events') || kinds.join(',')).split(',').map(value => value.trim()))];
  if (!selected.length || selected.some(kind => !kinds.includes(kind))) C.fail('Use comma-separated event types: member, audit, channel, role, message.');
  ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=?').run(guild.id);
  ctx.db.prepare('INSERT INTO sm_feeds VALUES(?,?,?) ON CONFLICT(guild) DO UPDATE SET channel=excluded.channel,kinds=excluded.kinds')
    .run(guild.id, channel.id, JSON.stringify(selected));
  return 'Event feed saved. Only event types and IDs are recorded.';
}
function memberAdd(member, ctx, attribution) {
  const details = attribution ? ` Invite: ${attribution.status}${attribution.inviter ? `; inviter ${attribution.inviter}` : ''} (${attribution.reason}).` : '';
  enqueue(member.guild, ctx, 'member', `Member joined: ${member.id}.${details}`);
}
function memberRemove(member, ctx) { enqueue(member.guild, ctx, 'member', `Member left: ${member.id}.`); }
function memberUpdate(before, after, ctx) {
  if (!C.scoped(after.guild, ctx)) return;
  const added = [...after.roles.cache.keys()].filter(id => !before.roles.cache.has(id));
  const removed = [...before.roles.cache.keys()].filter(id => !after.roles.cache.has(id));
  if (added.length || removed.length) enqueue(after.guild, ctx, 'member', `Member roles changed: ${after.id}. Added IDs: ${added.join(', ') || 'none'}. Removed IDs: ${removed.join(', ') || 'none'}.`);
}
function auditLogEntryCreate(entry, guild, ctx) {
  if (!C.scoped(guild, ctx) || !/^\d{17,20}$/.test(entry.id || '') || !Number.isInteger(entry.action)) return;
  // No reasons, change values, webhook URLs, invite codes or target names are copied.
  enqueue(guild, ctx, 'audit', `Audit entry ${entry.id}: action ${entry.action}; executor ${/^\d{17,20}$/.test(entry.executorId || '') ? entry.executorId : 'unknown'}; target ${/^\d{17,20}$/.test(entry.targetId || '') ? entry.targetId : 'unavailable'}.`);
}
async function serverEvent(event, subject, ctx) {
  const match = /^(channel|role)(Create|Update|Delete)$/.exec(event);
  if (!match || !C.scoped(subject?.guild, ctx)) return;
  // Channel changes are metadata-only; private channel events are omitted entirely.
  if (match[1] === 'channel' && !C.publicChannel(subject, subject.guild)) return;
  enqueue(subject.guild, ctx, match[1], `${event}: ${subject.id}.`);
}
async function messageDelete(message, ctx) {
  if (!C.scoped(message?.guild, ctx)) return;
  const channel = await message.guild.channels.fetch(message.channelId).catch(() => null);
  if (!C.publicChannel(channel, message.guild)) return;
  enqueue(message.guild, ctx, 'message', `Message deleted: ${message.id}; channel ${message.channelId}.`);
}
async function messageUpdate(before, after, ctx) {
  if (!C.scoped(after?.guild, ctx) || before.editedTimestamp === after.editedTimestamp || !after.editedTimestamp) return;
  const channel = await after.guild.channels.fetch(after.channelId).catch(() => null);
  if (!C.publicChannel(channel, after.guild)) return;
  enqueue(after.guild, ctx, 'message', `Message edited: ${after.id}; channel ${after.channelId}.`);
}
async function tick(client, ctx, now) {
  const guildId = ctx.config.server.id;
  const rows = ctx.db.prepare('SELECT * FROM sm_feed_queue WHERE guild=? AND due<=? ORDER BY id LIMIT 25').all(guildId, now);
  if (!rows.length) return;
  const guild = await client.guilds.fetch(guildId);
  for (const row of rows) {
    const feed = ctx.db.prepare('SELECT * FROM sm_feeds WHERE guild=?').get(guildId);
    if (!feed) break;
    try {
      const channel = await C.targetChannel(guild, feed.channel, { privateOnly: true });
      // Reconfiguration cannot redirect a previously selected queued event to a different channel.
      if (!ctx.db.prepare('SELECT 1 FROM sm_feed_queue WHERE id=? AND guild=?').get(row.id, guildId)) continue;
      await channel.send({ content: `${row.body}\nEvent ID: ${row.id}`, allowedMentions: { parse: [] } });
      ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=? AND id=?').run(guildId, row.id);
    } catch {
      if (row.attempts >= 4) ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=? AND id=?').run(guildId, row.id);
      else ctx.db.prepare('UPDATE sm_feed_queue SET attempts=attempts+1,due=? WHERE guild=? AND id=?').run(now + 60000 * 2 ** row.attempts, guildId, row.id);
    }
  }
}

module.exports = { configure, enqueue, memberAdd, memberRemove, memberUpdate, auditLogEntryCreate, serverEvent, messageDelete, messageUpdate, tick };

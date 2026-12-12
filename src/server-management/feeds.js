'use strict';

const C = require('./common');
const { AuditLogEvent } = require('discord.js');
const { attribution } = require('./invites');
const kinds = ['member', 'audit', 'channel', 'role', 'message'];
function enqueue(guild, ctx, kind, body, now = Date.now()) {
  if (!C.scoped(guild, ctx)) return;
  const feed = ctx.db.prepare('SELECT * FROM sm_feeds WHERE guild=?').get(guild.id);
  if (!feed || !JSON.parse(feed.kinds).includes(kind)) return;
  // Cap offline delivery volume. Bodies contain only event types and identifiers, never content.
  if (ctx.db.prepare('SELECT count(*) AS n FROM sm_feed_queue WHERE guild=?').get(guild.id).n >= 1000) return;
  const summary = body.length <= 1700 ? body : body.slice(0, 1699).replace(/[\uD800-\uDBFF]$/, '') + '…';
  ctx.db.prepare('INSERT INTO sm_feed_queue(guild,body,due) VALUES(?,?,?)').run(guild.id, `${summary}\n<t:${Math.floor(now / 1000)}:R>`, now);
}
async function configure(interaction, ctx) {
  const actor = await C.staff(interaction, ctx);
  const guild = interaction.guild;
  if (interaction.options.getSubcommand() === 'off') {
    ctx.db.prepare('DELETE FROM sm_feeds WHERE guild=?').run(guild.id);
    const removed = ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=?').run(guild.id).changes;
    return 'Event feed disabled.' + (removed ? ` Discarded ${removed} queued event${removed === 1 ? '' : 's'}.` : '');
  }
  const channel = interaction.options.getChannel('channel', true);
  await C.targetChannel(guild, channel.id, { actor, privateOnly: true });
  const selected = [...new Set((interaction.options.getString('events') || kinds.join(',')).split(',').map(value => value.trim().toLowerCase()))];
  if (!selected.length || selected.some(kind => !kinds.includes(kind))) C.fail('Choose event types separated by commas. Use `member`, `audit`, `channel`, `role` or `message`.');
  const removed = ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=?').run(guild.id).changes;
  ctx.db.prepare('INSERT INTO sm_feeds VALUES(?,?,?) ON CONFLICT(guild) DO UPDATE SET channel=excluded.channel,kinds=excluded.kinds')
    .run(guild.id, channel.id, JSON.stringify(selected));
  return `**Event feed · <#${channel.id}>**\n${selected.join(' · ')}\nMessage content and audit reasons are excluded.` +
    (removed ? ` Discarded ${removed} queued event${removed === 1 ? '' : 's'} from the previous feed.` : '');
}
function memberAdd(member, ctx, result) {
  const details = result ? `\n${attribution(result)}` : '';
  enqueue(member.guild, ctx, 'member', `**Member joined** · \`${member.id}\`${details}`);
}
function memberRemove(member, ctx) { enqueue(member.guild, ctx, 'member', `**Member left** · \`${member.id}\``); }
function roleChanges(action, ids) {
  const shown = ids.slice(0, 30).map(id => `\`${id}\``).join(', ');
  return ids.length ? `\n${action} · ${shown}${ids.length > 30 ? ` · +${ids.length - 30} more` : ''}` : '';
}
function memberUpdate(before, after, ctx) {
  if (!C.scoped(after.guild, ctx)) return;
  const added = [...after.roles.cache.keys()].filter(id => !before.roles.cache.has(id));
  const removed = [...before.roles.cache.keys()].filter(id => !after.roles.cache.has(id));
  if (added.length || removed.length) enqueue(after.guild, ctx, 'member', `**Member roles changed** · \`${after.id}\`${roleChanges('Added', added)}${roleChanges('Removed', removed)}`);
}
function auditLogEntryCreate(entry, guild, ctx) {
  if (!C.scoped(guild, ctx) || !/^\d{17,20}$/.test(entry.id || '') || !Number.isInteger(entry.action)) return;
  // No reasons, change values, webhook URLs, invite codes or target names are copied.
  const action = AuditLogEvent[entry.action]?.replace(/([a-z])([A-Z])/g, '$1 $2') || `Action ${entry.action}`;
  const id = value => /^\d{17,20}$/.test(value || '') ? `\`${value}\`` : 'Unavailable';
  enqueue(guild, ctx, 'audit', `**Audit · ${action}** · ${id(entry.id)}\nBy ${id(entry.executorId)} · Target ${id(entry.targetId)}`);
}
async function serverEvent(event, subject, ctx) {
  const match = /^(channel|role)(Create|Update|Delete)$/.exec(event);
  if (!match || !C.scoped(subject?.guild, ctx)) return;
  // Channel changes are metadata-only; private channel events are omitted entirely.
  if (match[1] === 'channel' && !C.publicChannel(subject, subject.guild)) return;
  enqueue(subject.guild, ctx, match[1], `**${match[1] === 'role' ? 'Role' : 'Channel'} ${match[2].toLowerCase()}d** · \`${subject.id}\``);
}
async function messageDelete(message, ctx) {
  if (!C.scoped(message?.guild, ctx)) return;
  const channel = await message.guild.channels.fetch(message.channelId).catch(() => null);
  if (!C.publicChannel(channel, message.guild)) return;
  enqueue(message.guild, ctx, 'message', `**Message deleted** · \`${message.id}\` · Channel \`${message.channelId}\``);
}
async function messageUpdate(before, after, ctx) {
  if (!C.scoped(after?.guild, ctx) || before.editedTimestamp === after.editedTimestamp || !after.editedTimestamp) return;
  const channel = await after.guild.channels.fetch(after.channelId).catch(() => null);
  if (!C.publicChannel(channel, after.guild)) return;
  enqueue(after.guild, ctx, 'message', `**Message edited** · \`${after.id}\` · Channel \`${after.channelId}\``);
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
      await channel.send({ content: `${row.body} · Event #${row.id}`, allowedMentions: { parse: [] } });
      ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=? AND id=?').run(guildId, row.id);
    } catch {
      if (row.attempts >= 4) ctx.db.prepare('DELETE FROM sm_feed_queue WHERE guild=? AND id=?').run(guildId, row.id);
      else ctx.db.prepare('UPDATE sm_feed_queue SET attempts=attempts+1,due=? WHERE guild=? AND id=?').run(now + 60000 * 2 ** row.attempts, guildId, row.id);
    }
  }
}

module.exports = { configure, enqueue, memberAdd, memberRemove, memberUpdate, auditLogEntryCreate, serverEvent, messageDelete, messageUpdate, tick };

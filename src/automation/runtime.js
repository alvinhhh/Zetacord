'use strict';

const { store } = require('./store');
const { P, fail, home, has, fresh, operator, bot, target, noMentions, render, matches } = require('./safety');
const { reserved } = require('./prefix');
const { assertTarget } = require('../moderation/core');
const ticking = new WeakSet();
const { snapshot } = require('../sql');
const filters = snapshot('automation_rules', (db, guild) => {
  const channels = new Map();
  for (const row of store(db).list(guild, 'autodelete')) {
    const id = row.data.channel;
    if (!channels.has(id)) channels.set(id, []);
    channels.get(id).push(row);
  }
  return channels;
});
const responders = snapshot('automation_rules', (db, guild) =>
  store(db).list(guild, 'responder').map(row => ({ row, trigger: row.data.trigger.toLowerCase() })));

async function sendResponse(row, m, context, args = '', now = Date.now()) {
  const db = store(context.db), { data } = row;
  if (!home(m.guild, context) || (data.channel && data.channel !== m.channelId)) return false;
  try {
    const caller = await fresh(m.guild, m.author.id);
    if (data.roles.length && !data.roles.some(id => caller.roles.cache.has(id))) return false;
    const actor = await operator(m.guild, row.actor_id);
    const channel = await target(m.guild, m.channelId, actor, [P.SendMessages]);
    if (!channel.permissionsFor(caller)?.has([P.ViewChannel, P.SendMessages])) return false;
    if (!db.current(row)) return false;
    if (!db.cooldown(m.guild.id, `response:${row.kind}:${row.name}`, now, data.cooldown)) return false;
    if (!db.cooldown(m.guild.id, `responses:${channel.id}`, now, 5000)) return false;
    await channel.send({ content: render(data.template, { guild: m.guild, user: m.author, channel, args }), allowedMentions: noMentions });
    return true;
  } catch (error) { db.error(row, error); return false; }
}

async function filterMessage(m, context) {
  if (!home(m.guild, context) || !m.author || m.author.bot || m.webhookId || m.system) return false;
  if (m.pinned) return false;
  const db = store(context.db), now = Date.now();
  const rows = filters(context.db, m.guild.id).get(m.channelId);
  if (!rows) return false;
  for (const row of rows) {
    if (!matches(row.data.filter, m, row.data.text)) continue;
    try {
      const member = await fresh(m.guild, m.author.id);
      if (has(member, P.ManageMessages) || row.data.exemptRoles.some(id => member.roles.cache.has(id))) continue;
      const actor = await operator(m.guild, row.actor_id);
      const channel = await target(m.guild, m.channelId, actor, [P.ManageMessages], [P.ViewChannel, P.ManageMessages]);
      if (channel.id !== m.channelId || !db.current(row)) continue;
      await m.delete();
      return true;
    } catch (error) { db.error(row, error); }
  }
  return false;
}

async function textCommand(m, context) {
  if (!home(m.guild, context) || !m.author || m.author.bot || m.webhookId || m.system) return false;
  const db = store(context.db), now = Date.now();
  const content = (m.content ?? '').trim();
  const prefix = context.config.client?.prefix;
  if (prefix && content.startsWith(prefix)) {
    const words = content.slice(prefix.length).trim();
    const key = words.split(/\s+/, 1)[0].toLowerCase();
    if (reserved(key, context.commands)) return false;
    const row = db.get(m.guild.id, 'custom', key);
    if (row) return sendResponse(row, m, context, words.slice(key.length).trim(), now);
  }
  const rules = responders(context.db, m.guild.id);
  if (!rules.length) return false;
  const input = content.toLowerCase();
  for (const { row, trigger } of rules) {
    if (row.data.channel && row.data.channel !== m.channelId) continue;
    const hit = row.data.match === 'contains' ? input.includes(trigger)
      : row.data.match === 'starts-with' ? input.startsWith(trigger) : input === trigger;
    if (hit && await sendResponse(row, m, context, '', now)) return true;
  }
  return false;
}

async function announce(member, context, event) {
  const db = store(context.db), row = db.get(member.guild.id, 'announcement', event);
  if (!row) return;
  try {
    const actor = await operator(member.guild, row.actor_id);
    const channel = await target(member.guild, row.data.channel, actor, [P.SendMessages]);
    if (!db.current(row)) return;
    // One announcement per channel per five seconds bounds join/leave raid spam.
    if (!db.cooldown(member.guild.id, `announcement:${channel.id}`, Date.now(), 5000)) return;
    await channel.send({ content: render(row.data.template, { guild: member.guild, user: member.user, channel }), allowedMentions: noMentions });
  } catch (error) { db.error(row, error); }
}

async function memberAdd(member, context) {
  if (!home(member.guild, context) || member.user.bot) return false;
  const db = store(context.db), row = db.get(member.guild.id, 'joinpolicy', 'age');
  if (row && Number.isFinite(member.user.createdTimestamp) && Date.now() - member.user.createdTimestamp < row.data.minimumAge) {
    try {
      const actor = await operator(member.guild, row.actor_id);
      const channel = await target(member.guild, row.data.channel, actor, [P.SendMessages]);
      const current = await fresh(member.guild, member.id);
      if (!has(current, P.ManageGuild) && current.id !== member.guild.ownerId && db.current(row)) {
        let kicked = false;
        if (row.data.action === 'kick') {
          const moderator=await operator(member.guild,row.actor_id,P.KickMembers);
          const me=await bot(member.guild);
          assertTarget(member.guild,moderator,me,current);
          if (!has(me, P.KickMembers) || !current.kickable) fail('The bot cannot kick this member. Check Kick Members and role hierarchy.');
          if (!db.current(row)) return false;
          await current.kick(`Account is younger than ${row.data.minimumAge / 3600000} hours`);
          kicked = true;
        }
        try {
          if (db.cooldown(member.guild.id, `joinpolicy-log:${channel.id}`, Date.now(), 5000)) {
            await channel.send({ content: `${kicked ? 'Kicked' : 'Account age alert:'} <@${member.id}> · account younger than ${row.data.minimumAge / 3600000} hours.`, allowedMentions: noMentions });
          }
        } catch (error) { db.error(row, error); }
        if (kicked) return true;
      }
    } catch (error) { db.error(row, error); }
  }
  await announce(member, context, 'join');
  return false;
}

async function memberRemove(member, context) {
  if (!home(member.guild, context) || member.user.bot) return;
  await announce(member, context, 'leave');
}

async function tick(client, context, now = Date.now()) {
  if (ticking.has(context.db)) return;
  ticking.add(context.db);
  try {
    const db = store(context.db);
    db.cleanup(now);
    const guildId = context.config?.server?.id;
    if (!guildId) return;
    for (const row of db.due(now, guildId)) {
      try {
        if (!db.claim(row, now)) continue;
        const guild = client.guilds.cache.get(row.guild_id) ?? await client.guilds.fetch(row.guild_id);
        if (!home(guild, context)) continue;
        const actor = await operator(guild, row.actor_id);
        const purge = row.kind === 'autopurge';
        const channel = await target(guild, row.data.channel, actor, purge ? [P.ManageMessages] : [P.SendMessages],
          purge ? [P.ViewChannel, P.ManageMessages, P.ReadMessageHistory] : [P.ViewChannel, P.SendMessages]);
        if (!db.current(row)) continue;
        if (row.kind === 'timedpost') {
          await channel.send({ content: render(row.data.template, { guild, channel }), allowedMentions: noMentions });
        } else if (purge) {
          // A single page per run. Bulk-delete excludes the 14-day boundary and pinned messages.
          const recent = await channel.messages.fetch({ limit: 100, cache: false });
          const candidates = [...recent.values()].filter(m => !m.pinned && Number.isFinite(m.createdTimestamp)
            && now - m.createdTimestamp >= row.data.minimumAge && now - m.createdTimestamp < 14 * 86400000 - 10000
            && matches(row.data.filter, m, row.data.text));
          if (!db.current(row)) continue;
          if (candidates.length) await channel.bulkDelete(candidates, true);
        }
      } catch (error) { db.error(row, error); }
    }
  } finally { ticking.delete(context.db); }
}

async function message(m, context) {
  return await filterMessage(m, context) || textCommand(m, context);
}
module.exports = { message, filterMessage, textCommand, memberAdd, memberRemove, tick, sendResponse };

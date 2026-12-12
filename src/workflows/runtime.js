'use strict';
const { store } = require('./store');
const { snapshot } = require('../sql');
const rules = snapshot('server_workflows', (db, guild) => {
  const byEvent = new Map();
  for (const row of store(db).list(guild, 'rule')) {
    if (!row.enabled) continue;
    const { event, conditions, actions, cooldownSeconds } = row.spec;
    const channels = new Set(actions.filter(a => a.channel).map(a => a.channel));
    const scopes = [[`rule:${row.name}`, cooldownSeconds * 1000], ['server', 1000],
      ...[...channels].map(id => [`channel:${id}`, 5000])];
    if (!byEvent.has(event)) byEvent.set(event, []);
    byEvent.get(event).push({ row, scopes, contains: conditions.contains?.toLowerCase() });
  }
  return byEvent;
});
const { render, renderEmbed } = require('./schema');
const { P, fail, home, fresh, operator, bot, target, noMentions } = require('../automation/safety');
async function source(guild, channel, actor, history = false) {
  const live = await guild.channels.fetch(channel.id);
  if (!live || live.guildId !== guild.id) fail('The event channel is unavailable.');
  const permissions = [P.ViewChannel, ...(history ? [P.ReadMessageHistory] : [])];
  if (!live.permissionsFor(actor)?.has(permissions) || !live.permissionsFor(await bot(guild))?.has(permissions)) fail('The configuring member or bot cannot access the event channel.');
  return live;
}
async function roleTarget(guild, roleId, actor) {
  if (!actor.permissions.has(P.ManageRoles)) fail('The configuring member needs Manage Roles.');
  const me = await bot(guild), role = await guild.roles.fetch(roleId);
  if (!me.permissions.has(P.ManageRoles) || !role || role.guild.id !== guild.id || role.id === guild.id || role.managed || role.permissions.bitfield !== 0n) fail('Choose an unmanaged role with no server permissions.');
  if (!me.roles.highest || me.roles.highest.comparePositionTo(role) <= 0 || (actor.id !== guild.ownerId && (!actor.roles.highest || actor.roles.highest.comparePositionTo(role) <= 0))) fail('The role must be below the configuring member and bot.');
  return role;
}
async function validateReferences(guild, actor, spec) {
  for (const id of spec.conditions.channels ?? []) await source(guild, { id }, actor, spec.event.startsWith('message') || spec.event.startsWith('reaction'));
  for (const id of [...(spec.conditions.roles ?? []), ...(spec.conditions.withoutRoles ?? [])]) if (!await guild.roles.fetch(id)) fail('A condition role is unavailable.');
  for (const action of spec.actions) {
    if (action.role) await roleTarget(guild, action.role, actor);
    else await target(guild, action.channel, actor, [P.SendMessages, ...(action.type === 'embed' ? [P.EmbedLinks] : [])], [P.ViewChannel, P.SendMessages, ...(action.type === 'embed' ? [P.EmbedLinks] : [])]);
  }
}
function matchesEvent(c, event, now, contains, content) {
  if (c.channels?.length && !c.channels.includes(event.channel?.id)) return false;
  if (contains !== undefined && !content?.includes(contains)) return false;
  if (c.hasAttachment !== undefined && (event.hasAttachment === undefined || c.hasAttachment !== event.hasAttachment)) return false;
  if (c.emoji !== undefined && c.emoji !== event.emoji) return false;
  if (c.messageId !== undefined && c.messageId !== event.messageId) return false;
  if (c.minimumAccountAgeHours !== undefined || c.maximumAccountAgeHours !== undefined) {
    if (!Number.isFinite(event.user?.createdTimestamp)) return false;
    const age = (now - event.user.createdTimestamp) / 3600000;
    if (age < (c.minimumAccountAgeHours ?? 0) || age > (c.maximumAccountAgeHours ?? Infinity)) return false;
  }
  return true;
}
async function dispatch(event, context, now = Date.now()) {
  if (!home(event.guild, context) || !event.user || event.user.bot || event.webhook || event.system) return false;
  const db = store(context.db);
  const candidates = rules(context.db, event.guild.id).get(event.event);
  if (!candidates) return false;
  let content;
  for (const { row, scopes, contains } of candidates) {
    const c = row.spec.conditions;
    if (contains !== undefined) content ??= event.content?.toLowerCase();
    if (!matchesEvent(c, event, now, contains, content)) continue;
    if (!db.available(event.guild.id, scopes, now)) continue;
    try {
      const needsMember = row.spec.conditions.roles?.length || row.spec.conditions.withoutRoles?.length || row.spec.actions.some(a => a.role);
      const member = needsMember ? await fresh(event.guild, event.user.id) : null;
      if (c.roles?.length && (!member || !c.roles.some(id => member.roles.cache.has(id)))) continue;
      if (c.withoutRoles?.length && (!member || c.withoutRoles.some(id => member.roles.cache.has(id)))) continue;
      let actor = await operator(event.guild, row.actor_id);
      for (const channel of [event.channel, event.beforeChannel, event.afterChannel].filter((v, i, a) => v && a.findIndex(x => x?.id === v.id) === i)) await source(event.guild, channel, actor, event.event.startsWith('message') || event.event.startsWith('reaction'));
      await validateReferences(event.guild, actor, row.spec);
      if (!db.current(row)) continue;
      if (!db.claim(event.guild.id, scopes, now)) continue;
      for (const action of row.spec.actions) {
        // Re-fetch authority and source access for each independent action.
        actor = await operator(event.guild, row.actor_id);
        for (const channel of [event.channel, event.beforeChannel, event.afterChannel].filter(Boolean)) await source(event.guild, channel, actor, event.event.startsWith('message') || event.event.startsWith('reaction'));
        if (action.role) {
          const role = await roleTarget(event.guild, action.role, actor), current = await fresh(event.guild, event.user.id);
          if (current.user.bot || current.id === event.guild.ownerId || current.permissions.has(P.ManageGuild) || !current.manageable || (actor.id !== event.guild.ownerId && actor.roles.highest.comparePositionTo(current.roles.highest) <= 0)) fail('The workflow cannot change this member’s roles.');
          if (!db.current(row)) break;
          await current.roles[action.type === 'role-add' ? 'add' : 'remove'](role.id, `Server workflow ${row.name}`);
        } else {
          const channel = await target(event.guild, action.channel, actor, [P.SendMessages, ...(action.type === 'embed' ? [P.EmbedLinks] : [])], [P.ViewChannel, P.SendMessages, ...(action.type === 'embed' ? [P.EmbedLinks] : [])]);
          if (!db.current(row)) break;
          await channel.send({ ...(action.type === 'embed' ? { embeds: [renderEmbed(action.embed, event)] } : { content: render(action.text, event) }), allowedMentions: noMentions });
        }
      }
    } catch (error) { db.error(row, error); }
  }
  // Workflows observe events without suppressing moderation, commands, or welcomes.
  return false;
}
const messageEvent = (m, event) => ({ event, guild: m.guild, user: m.author, channel: m.channel ?? { id: m.channelId }, messageId: m.id,
  content: m.content ?? undefined, hasAttachment: m.attachments ? Boolean(m.attachments.size) : undefined, webhook: m.webhookId, system: m.system });
const memberEvent = (m, event) => ({ event, guild: m.guild, user: m.user });
const reactionEvent = (r, u, event) => ({ ...messageEvent(r.message, event), user: u, emoji: r.emoji.id ?? r.emoji.name });
module.exports = {
  dispatch, source, roleTarget, validateReferences,
  message: (m, context) => dispatch(messageEvent(m, 'message'), context),
  messageUpdate: (before, after, context) => before.content === after.content ? false : dispatch(messageEvent(after, 'message-edit'), context),
  messageDelete: (m, context) => dispatch(messageEvent(m, 'message-delete'), context),
  memberAdd: (m, context) => dispatch(memberEvent(m, 'member-join'), context),
  memberRemove: (m, context) => dispatch(memberEvent(m, 'member-leave'), context),
  reaction: (r, u, context) => dispatch(reactionEvent(r, u, 'reaction-add'), context),
  reactionRemove: (r, u, context) => dispatch(reactionEvent(r, u, 'reaction-remove'), context),
  async voiceStateUpdate(before, after, context) {
    if (before.channelId === after.channelId) return false;
    const event = !before.channelId ? 'voice-join' : !after.channelId ? 'voice-leave' : 'voice-move';
    return dispatch({ event, guild: after.guild, user: after.member?.user ?? before.member?.user,
      channel: after.channel ?? before.channel, beforeChannel: before.channel, afterChannel: after.channel }, context);
  },
};

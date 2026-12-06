'use strict';

const { SlashCommandBuilder, PermissionFlagsBits: P, ChannelType, EmbedBuilder, MessageFlags } = require('discord.js');
const { ModerationError, MAX_TIMEOUT, parseDuration, requirePermission, assertTarget,
  assertRole, assertMuteRoleConfig, assertMuteRoleRemoval, assertSafeMuteRole, display, auditReason, configuredGuild, truncate } = require('./moderation/core');
const { getStore } = require('./moderation/store');
const { exclusive, makeRecord, recordAction, sendLog, ready } = require('./moderation/service');

const CHANNEL_TYPES = [ChannelType.GuildText, ChannelType.GuildAnnouncement];
const LOCK_BITS = ['SendMessages', 'SendMessagesInThreads', 'CreatePublicThreads', 'CreatePrivateThreads'];
const noMentions = { parse: [] };

const historyClears = require('./moderation/history-clears');
const caseOutbox = require('./moderation/case-outbox');
const readOnly = new Set(['baninfo', 'history']);
function init(db) {
  historyClears.init(db);
  caseOutbox.init(db);
  db.exec(`CREATE TABLE IF NOT EXISTS moderation_requests (
    guild TEXT NOT NULL, request TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(guild,request));
    CREATE INDEX IF NOT EXISTS moderation_requests_created ON moderation_requests(created)`);
}
function reserveRequest(db, interaction) {
  if (!db?.prepare) throw new ModerationError('Moderation request storage is unavailable. Restore it before applying a change.');
  const now = Date.now();
  if (!interaction.id || !Number.isFinite(interaction.createdTimestamp) ||
      interaction.createdTimestamp > now + 60_000 || now - interaction.createdTimestamp >= 15 * 60_000)
    throw new ModerationError('This interaction expired. Check the current state before submitting another command.');
  let saved;
  try {
    saved = db.prepare('INSERT OR IGNORE INTO moderation_requests VALUES (?,?,?)').run(interaction.guild.id, interaction.id, now);
  } catch { throw new ModerationError('Moderation request storage is unavailable. Restore it before applying a change.'); }
  if (!saved.changes) throw new ModerationError('This moderation request was already received. Check the current state and case history.');
}
async function tick(client, context, now = Date.now()) {
  context.db.prepare('DELETE FROM moderation_requests WHERE created<?').run(now - 86_400_000);
  await caseOutbox.flush(context, { now });
}

// Use the same member lock as timed-mute expiry. Resolve permissions only after acquiring it.
function moderationKey(name, interaction) {
  const { options, guild } = interaction;
  if (readOnly.has(name)) return null;
  if (['lock', 'unlock', 'purge'].includes(name)) {
    return `channel:${guild.id}:${options.getChannel('channel')?.id || interaction.channelId}`;
  }
  const userID = name === 'unban' ? options.getString('user-id', true) : options.getUser('user', true).id;
  return `member:${guild.id}:${userID}`;
}

function command(name, description, permission, options, action) {
  const data = new SlashCommandBuilder().setName(name).setDescription(description)
    .setDefaultMemberPermissions(permission);
  options?.(data);
  return { data, async execute(interaction, context) {
    let output;
    try {
      if (!interaction.guild || !interaction.inGuild()) throw new ModerationError('Use this command in a server.');
      if (!configuredGuild(context.config, interaction.guild.id)) throw new ModerationError('This command is not enabled in this server.');
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      const guild = interaction.guild;
      const run = async () => {
        // A member fetch refreshes assigned IDs. Permission bits and hierarchy live on guild roles.
        await guild.roles.fetch();
        const [actor, bot] = await Promise.all([
          guild.members.fetch({ user: interaction.user.id, force: true }), guild.members.fetchMe({ force: true }),
        ]);
        requirePermission(actor, permission, 'You do not have permission to use this command.');
        if (!readOnly.has(name)) reserveRequest(context.db, interaction);
        return action({ interaction, context, guild, actor, bot, permission });
      };
      const key = moderationKey(name, interaction);
      output = key ? await exclusive(key, run) : await run();
    } catch (error) {
      const content = error instanceof ModerationError ? error.message : publicError(error);
      const reply = { content, allowedMentions: noMentions };
      if (interaction.deferred || interaction.replied) return interaction.editReply(reply);
      return interaction.reply({ ...reply, flags: MessageFlags.Ephemeral });
    }
    const reply = typeof output === 'string' ? { content: output } : output;
    try {
      await interaction.editReply({ ...reply, allowedMentions: noMentions });
    } catch {
      // The action already finished. A delivery error must never re-run it or report a failed action.
      await interaction.followUp({ ...reply, allowedMentions: noMentions, flags: MessageFlags.Ephemeral });
    }
  } };
}

function refusedByDiscord(error) {
  return [400, 401, 403, 404, 429].includes(Number(error?.status)) ||
    [50001, 50013, 10007, 10011].includes(Number(error?.code));
}

function publicError(error) {
  const code = Number(error?.code);
  if ([50001, 50013].includes(code)) return 'Discord denied the action. Check the bot’s permissions and role position.';
  if (code === 10007) return 'That user is no longer a member of this server.';
  if (code === 10026) return 'That user is not banned from this server.';
  if (code === 11000) return 'A moderation operation is already recorded for this target. Review it before retrying.';
  return 'The moderation operation could not be completed. Check the current server state before retrying.';
}

function userOption(data) {
  data.addUserOption(option => option.setName('user').setDescription('Member or user').setRequired(true));
}
function reasonOption(data) {
  data.addStringOption(option => option.setName('reason').setDescription('Reason for the action').setRequired(true).setMaxLength(400));
}
function memberReason(data) { userOption(data); reasonOption(data); }
function reasonOf(interaction) {
  const reason = interaction.options.getString('reason', true).trim();
  if (!reason) throw new ModerationError('Enter a reason.');
  return reason;
}
async function targetOf(env, user = env.interaction.options.getUser('user', true)) {
  const member = await env.guild.members.fetch({ user: user.id, force: true });
  assertTarget(env.guild, env.actor, env.bot, member);
  return member;
}
async function logged(env, store, user, type, reason, message, extra) {
  return message + await recordAction(store, env.guild, env.context,
    makeRecord(env.guild, user, env.interaction.user, type, reason, extra));
}

const commands = [];
for (const name of ['ban', 'softban', 'kick', 'warn']) {
  const permission = name === 'kick' ? P.KickMembers : name === 'warn' ? P.ModerateMembers : P.BanMembers;
  commands.push(command(name, { ban: 'Ban a member', softban: 'Remove a member and delete recent messages',
    kick: 'Kick a member', warn: 'Record a warning for a member' }[name], permission, data => {
    memberReason(data);
    if (name !== 'warn') data.addBooleanOption(option => option.setName('preview')
      .setDescription('Check the target and permissions without applying the action'));
  }, async env => {
    const user = env.interaction.options.getUser('user', true);
    const member = await targetOf(env, user);
    if (name !== 'warn') requirePermission(env.bot, permission, 'The bot does not have permission to perform this action.');
    const reason = reasonOf(env.interaction);
    const store = await getStore(env.context);
    if (name !== 'warn' && env.interaction.options.getBoolean('preview')) {
      const effect = { kick: 'Remove the member', ban: 'Ban the member and keep existing messages',
        softban: 'Ban the member, delete their last 24 hours of messages, then unban them' }[name];
      return `Preview for ${display(user)} (${user.id})\n${effect}.\nReason: ${reason}\nRun /${name} without preview to apply it.`;
    }
    const audit = auditReason(env.interaction.user, reason);
    let message;
    if (name === 'kick') { await member.kick(audit); message = `Kicked ${display(user)}.`; }
    if (name === 'ban' || name === 'softban') {
      await env.guild.bans.create(user.id, { reason: audit, deleteMessageSeconds: name === 'softban' ? 86400 : 0 });
      if (name === 'softban') {
        try { await env.guild.bans.remove(user.id, audit); }
        catch {
          return logged(env, store, user, 'Ban', `${reason} (softban unban failed)`,
            `Banned ${display(user)}, but the unban failed. Use /unban to finish the softban.`);
        }
      }
      message = `${name === 'ban' ? 'Banned' : 'Softbanned'} ${display(user)}.`;
    }
    if (name === 'warn') {
      // A warning is the saved record itself; a failed write must never report success.
      const record = makeRecord(env.guild, user, env.interaction.user, 'Warn', reason);
      await store.append(record);
      return `Warning recorded for ${display(user)}.${await sendLog(env.guild, env.context, record) ? '' : ' The configured log channel could not be updated.'}`;
    }
    return logged(env, store, user, { ban: 'Ban', softban: 'Softban', kick: 'Kick' }[name], reason, message);
  }));
}

commands.push(command('baninfo', 'Look up a current Discord ban by user ID', P.BanMembers, data => {
  data.addStringOption(option => option.setName('user-id').setDescription('Banned user ID')
    .setRequired(true).setMinLength(17).setMaxLength(20));
}, async env => {
  requirePermission(env.bot, P.BanMembers, 'The bot needs Ban Members to look up bans.');
  const id = env.interaction.options.getString('user-id', true);
  if (!/^\d{17,20}$/.test(id)) throw new ModerationError('Enter a valid user ID.');
  const ban = await env.guild.bans.fetch({ user: id, force: true, cache: false });
  return `Banned user · ${display(ban.user)} (${id})\nReason · ${ban.reason || 'No reason recorded.'}`;
}));

commands.push(command('unban', 'Unban a user by ID', P.BanMembers, data => {
  data.addStringOption(option => option.setName('user-id').setDescription('Banned user ID').setRequired(true).setMinLength(17).setMaxLength(20));
  reasonOption(data);
}, async env => {
  requirePermission(env.bot, P.BanMembers, 'The bot needs Ban Members to unban users.');
  const id = env.interaction.options.getString('user-id', true);
  if (!/^\d{17,20}$/.test(id)) throw new ModerationError('Enter a valid user ID.');
  const reason = reasonOf(env.interaction);
  const store = await getStore(env.context);
  const ban = await env.guild.bans.fetch({ user: id, force: true, cache: false });
  await env.guild.bans.remove(id, auditReason(env.interaction.user, reason));
  return logged(env, store, ban.user, 'Unban', reason, `Unbanned ${display(ban.user)}.`);
}));

commands.push(command('mute', 'Mute a member for a specified duration', P.ModerateMembers, data => {
  userOption(data);
  data.addStringOption(option => option.setName('duration').setDescription('Duration, such as 30m, 2h or 7d').setRequired(true).setMaxLength(20));
  reasonOption(data);
}, async env => {
  const user = env.interaction.options.getUser('user', true);
  const member = await targetOf(env, user);
  if (member.permissions.has(P.Administrator)) {
    throw new ModerationError('Members with Administrator permission cannot be muted.');
  }
  const roleID = env.context.config.role?.muted;
  const duration = parseDuration(env.interaction.options.getString('duration', true), roleID ? undefined : MAX_TIMEOUT);
  const reason = reasonOf(env.interaction);
  let role;
  if (roleID) {
    assertMuteRoleConfig(env.context.config, roleID);
    role = await env.guild.roles.fetch(roleID, { force: true });
    assertRole(env.guild, env.actor, env.bot, role);
    await assertSafeMuteRole(env.guild, role);
    if (member.roles.cache.has(role.id)) throw new ModerationError('This member already has the muted role. Use /unmute before setting a new mute.');
  } else {
    requirePermission(env.bot, P.ModerateMembers, 'The bot needs Moderate Members to apply timeouts.');
    if (!member.moderatable) throw new ModerationError('Discord does not allow the bot to time out this member.');
  }
  if (member.communicationDisabledUntilTimestamp > Date.now()) {
    throw new ModerationError('This member already has an active timeout. Use /unmute before setting a new mute.');
  }
  const store = await getStore(env.context);
  if (await store.getMute(env.guild.id, user.id)) throw new ModerationError('This member has a saved mute. Use /unmute before setting a new mute.');
  const expiresAt = new Date(Date.now() + duration);
  await store.createMute({ serverID: env.guild.id, userID: user.id, userName: user.username,
    kind: role ? 'role' : 'timeout', roleID: role?.id, expiresAt, moderatorID: env.actor.id, createdAt: new Date() });
  try {
    const audit = auditReason(env.interaction.user, reason);
    if (role) await member.roles.add(role.id, audit);
    else await member.disableCommunicationUntil(expiresAt, audit);
  } catch (error) {
    if (refusedByDiscord(error)) {
      try { await store.removeMute(env.guild.id, user.id); }
      catch { throw new ModerationError('Discord refused the mute. The pending deadline could not be cleared. Check /unmute before retrying.'); }
      throw new ModerationError(publicError(error));
    }
    // A dropped connection can follow a successful Discord write. Keep the deadline for recovery.
    throw new ModerationError(`${publicError(error)} The mute deadline is saved; use /unmute to clear it.`);
  }
  let warning = '';
  try { await store.activateMute(env.guild.id, user.id); }
  catch { warning = ' The mute deadline remains pending and will still be processed.'; }
  return await logged(env, store, user, 'Mute', reason,
    `Muted ${display(user)} until ${expiresAt.toISOString()}.`, { duration }) + warning;
}));

commands.push(command('unmute', 'Remove a mute or timeout from a member', P.ModerateMembers, memberReason, async env => {
  const user = env.interaction.options.getUser('user', true);
  const member = await targetOf(env, user);
  const reason = reasonOf(env.interaction);
  const store = await getStore(env.context);
  let saved = await store.getMute(env.guild.id, user.id);
  const roleID = saved?.recovery ? saved.recovery.roleID : saved ? saved.roleID : env.context.config.role?.muted;
  const failures = [], completed = [], notices = [];
  const explain = error => error instanceof ModerationError ? error.message : publicError(error);
  const remaining = {};
  let role;
  if (roleID && member.roles.cache.has(roleID)) {
    remaining.roleID = roleID;
    try {
      role = await env.guild.roles.fetch(roleID, { force: true });
      await assertMuteRoleRemoval(env.guild, env.actor, env.bot, role, env.context.config, saved);
    } catch (error) {
      role = null;
      if (!(saved?.state === 'active' && saved.kind === 'role' && saved.roleID === roleID)) remaining.roleBlocked = true;
      failures.push(`Role ${roleID}: ${explain(error)}`);
    }
  }
  const timeout = member.communicationDisabledUntilTimestamp;
  const expectedTimeout = saved?.recovery?.timeoutUntil && new Date(saved.recovery.timeoutUntil).getTime();
  let removeTimeout = timeout > Date.now() && (!saved?.recovery || timeout === expectedTimeout);
  if (timeout > Date.now() && saved?.recovery && timeout !== expectedTimeout) {
    notices.push('A different Discord timeout remains active.');
  }
  if (removeTimeout) {
    remaining.timeoutUntil = new Date(timeout);
    try {
      requirePermission(env.bot, P.ModerateMembers, 'The bot needs Moderate Members to remove timeouts.');
      if (!member.moderatable) throw new ModerationError('Discord does not allow the bot to remove this timeout.');
    } catch (error) { removeTimeout = false; failures.push(`Timeout: ${explain(error)}`); }
  }
  if (!Object.keys(remaining).length && !saved) throw new ModerationError('This member has no configured mute or timeout.');
  if (typeof store.setMuteRecovery !== 'function') throw new ModerationError('The moderation store must support mute recovery before removing a mute.');
  if (!saved) {
    await store.createMute({ serverID: env.guild.id, userID: user.id, userName: user.username,
      kind: remaining.roleID ? 'role' : 'timeout', roleID: remaining.roleID,
      expiresAt: new Date(), createdAt: new Date(), moderatorID: env.actor.id, recovery: { ...remaining } });
    saved = await store.getMute(env.guild.id, user.id);
  }
  await store.setMuteRecovery(saved, { ...remaining });
  let checkpointed = true;
  async function checkpoint() {
    try { await store.setMuteRecovery(saved, { ...remaining }); checkpointed = true; }
    catch { checkpointed = false; }
  }
  const audit = auditReason(env.interaction.user, reason);
  if (role) {
    try {
      await member.roles.remove(role.id, audit);
      delete remaining.roleID;
      delete remaining.roleBlocked;
      completed.push(`Removed role ${role.id}.`);
      await checkpoint();
    } catch (error) { failures.push(`Role ${roleID}: ${explain(error)}`); }
  }
  if (removeTimeout) {
    try {
      const fresh = await env.guild.members.fetch({ user: user.id, force: true });
      if (fresh?.guild?.id !== env.guild.id) throw new ModerationError('Select a member of this server.');
      if (fresh.communicationDisabledUntilTimestamp > Date.now() && fresh.communicationDisabledUntilTimestamp !== timeout) {
        notices.push('A different Discord timeout remains active.');
      } else if (fresh.communicationDisabledUntilTimestamp > Date.now()) {
        await fresh.timeout(null, audit);
        completed.push('Removed timeout.');
      }
      delete remaining.timeoutUntil;
      await checkpoint();
    } catch (error) { failures.push(`Timeout: ${explain(error)}`); }
  }
  await checkpoint();
  if (!checkpointed) notices.push('Mute recovery could not be saved. Check the member in Discord before retrying.');
  if (!Object.keys(remaining).length && checkpointed) {
    try { await store.removeMute(env.guild.id, user.id, saved); }
    catch { notices.push('The saved mute deadline could not be cleared; expiry processing will retry.'); }
  }
  const partial = failures.length > 0;
  const message = [partial ? `Unmute incomplete for ${display(user)}.` : `Unmuted ${display(user)}.`,
    ...completed, ...failures, ...notices].join(' ');
  const details = [...completed, ...failures, ...notices].join(' ');
  return logged(env, store, user, partial ? 'Unmute incomplete' : 'Unmute',
    details ? `${reason} ${details}` : reason, message);
}));

async function channelOf(env, permission) {
  const id = env.interaction.options.getChannel('channel')?.id || env.interaction.channelId;
  const channel = await env.guild.channels.fetch(id, { force: true });
  if (channel?.guild?.id !== env.guild.id || !CHANNEL_TYPES.includes(channel.type)) {
    throw new ModerationError('Select a text or announcement channel in this server.');
  }
  requirePermission(env.actor, P.ViewChannel, 'You cannot view that channel.', channel);
  requirePermission(env.actor, permission, 'You do not have permission to moderate that channel.', channel);
  requirePermission(env.bot, P.ViewChannel, 'The bot cannot view that channel.', channel);
  requirePermission(env.bot, permission, 'The bot does not have permission to moderate that channel.', channel);
  return channel;
}
function channelOption(data) {
  data.addChannelOption(option => option.setName('channel').setDescription('Channel to moderate').addChannelTypes(...CHANNEL_TYPES));
}

commands.push(command('purge', 'Delete up to 100 recent messages', P.ManageMessages, data => {
  data.addIntegerOption(option => option.setName('amount').setDescription('Number of messages').setRequired(true).setMinValue(1).setMaxValue(100));
  reasonOption(data); channelOption(data);
}, async env => {
  const channel = await channelOf(env, P.ManageMessages);
  requirePermission(env.bot, P.ReadMessageHistory, 'The bot needs Read Message History in that channel.', channel);
  const amount = env.interaction.options.getInteger('amount', true);
  if (!Number.isInteger(amount) || amount < 1 || amount > 100) throw new ModerationError('Enter an amount from 1 to 100.');
  const reason = reasonOf(env.interaction);
  const store = await getStore(env.context);
  const deleted = await channel.bulkDelete(amount, true);
  return logged(env, store, channel, 'Purge', reason,
    `Deleted ${deleted.size} message${deleted.size === 1 ? '' : 's'} in ${channel.name}. Messages older than 14 days are skipped.`, { channelID: channel.id });
}));

for (const name of ['lock', 'unlock']) {
  commands.push(command(name, name === 'lock' ? 'Prevent members from sending messages in a channel' : 'Restore sending permissions in a channel',
    P.ManageChannels, data => { reasonOption(data); channelOption(data); }, async env => {
      const channel = await channelOf(env, P.ManageChannels);
      requirePermission(env.actor, P.ManageRoles, 'You need Manage Roles to edit channel permission overwrites.', channel);
      requirePermission(env.bot, P.ManageRoles, 'The bot needs Manage Roles to edit channel permission overwrites.', channel);
      const reason = reasonOf(env.interaction);
      const store = await getStore(env.context);
      const saved = await store.getLock(env.guild.id, channel.id);
      let changes;
      if (name === 'lock') {
        if (saved) throw new ModerationError('This channel already has a saved lock. Use /unlock to restore its permissions.');
        const overwrite = channel.permissionOverwrites.cache.get(env.guild.id);
        const previous = Object.fromEntries(LOCK_BITS.map(bit => [bit,
          overwrite?.allow.has(P[bit], false) ? true : overwrite?.deny.has(P[bit], false) ? false : null]));
        await store.createLock({ serverID: env.guild.id, channelID: channel.id, previous, createdAt: new Date() });
        changes = Object.fromEntries(LOCK_BITS.map(bit => [bit, false]));
      } else {
        if (saved) {
          const current = channel.permissionOverwrites.cache.get(env.guild.id);
          // Restore only permissions still denied by this lock. Honor subsequent staff edits.
          changes = Object.fromEntries(LOCK_BITS.filter(bit => current?.deny.has(P[bit], false))
            .map(bit => [bit, saved.previous[bit] ?? null]));
        } else changes = { SendMessages: null };
      }
      try {
        if (Object.keys(changes).length) await channel.permissionOverwrites.edit(env.guild.id, changes, { reason: auditReason(env.interaction.user, reason) });
      }
      catch (error) {
        if (name === 'lock' && refusedByDiscord(error)) {
          try { await store.removeLock(env.guild.id, channel.id); }
          catch { throw new ModerationError('Discord refused the lock and its saved snapshot could not be cleared. Check the channel before retrying.'); }
          throw new ModerationError(publicError(error));
        }
        throw new ModerationError(`${publicError(error)}${name === 'lock' ? ' Original permissions are saved; use /unlock to restore them.' : ''}`);
      }
      if (name === 'unlock' && saved) {
        try { await store.removeLock(env.guild.id, channel.id); }
        catch { throw new ModerationError('Channel permissions were restored, but the saved lock could not be cleared. Retry /unlock.'); }
      }
      return logged(env, store, channel, name === 'lock' ? 'Lock' : 'Unlock', reason,
        `${name === 'lock' ? 'Locked' : 'Unlocked'} ${channel.name}.${name === 'lock' ? ' Members with explicit role or member overrides may still send messages.' : !saved ? ' Send Messages now inherits from server roles.' : ''}`, { channelID: channel.id });
    }));
}

commands.push(command('history', 'View moderation history for a user', P.ModerateMembers, data => {
  userOption(data);
  data.addIntegerOption(option => option.setName('page').setDescription('Page number').setMinValue(1));
}, async env => {
  const user = env.interaction.options.getUser('user', true);
  const page = env.interaction.options.getInteger('page') || 1;
  const { records, count } = await (await getStore(env.context)).history(env.guild.id, user.id, page, 5);
  const clear = historyClears.latest(env.context.db, env.guild.id, user.id);
  if (!records.length) {
    const message = count ? `No records on page ${page}. History has ${Math.ceil(count / 5)} pages.` : `No moderation history for ${display(user)}.`;
    return [message, clear].filter(Boolean).join('\n');
  }
  const embed = new EmbedBuilder().setTitle(truncate(`History: ${display(user)}`, 256)).setColor(0x5865f2)
    .setFooter({ text: [`Page ${page} of ${Math.ceil(count / 5)} · ${count} records`, clear].filter(Boolean).join('\n') });
  for (const record of records) {
    embed.addFields({ name: truncate(record.type || 'Record', 100),
      value: truncate(`Moderator: ${record.mod || 'Unknown'}\nDate: ${record.date || 'Unknown'}\nReason: ${record.reason || 'No reason recorded.'}`, 900) });
  }
  return { embeds: [embed] };
}));

commands.push(command('clearhistory', 'Delete moderation history for a user', P.Administrator, data => {
  memberReason(data);
  data.addBooleanOption(option => option.setName('confirm').setDescription('Confirm deleting this user’s history').setRequired(true));
}, async env => {
  if (!env.interaction.options.getBoolean('confirm', true)) throw new ModerationError('Set confirm to true to delete this user’s history.');
  const user = env.interaction.options.getUser('user', true);
  const reason = reasonOf(env.interaction);
  const store = await getStore(env.context);
  try { await caseOutbox.flushMember(env.context, store, env.guild.id, user.id); }
  catch { throw new ModerationError('History was retained. A pending case could not be saved to MongoDB. Try again after storage recovers.'); }
  // An expiry whose case reached Mongo may still be waiting for its deadline cleanup.
  // Finish that cleanup before deleting its case, so the expiry retry cannot recreate it.
  const saved = await store.getMute(env.guild.id, user.id);
  if (saved?.expiryLogID && await store.getMuteExpiry(saved)) {
    await store.removeMute(env.guild.id, user.id, saved);
  }
  // Pending writes may have taken time to drain. Authorize the deletion at its point of use.
  await env.guild.roles.fetch();
  const moderator = await env.guild.members.fetch({ user: env.interaction.user.id, force: true });
  requirePermission(moderator, P.Administrator, 'Administrator permission is required to clear history.');
  const count = await historyClears.clear(env.context.db, store, env.guild.id, user.id, env.actor.id, env.interaction.id);
  const sent = await sendLog(env.guild, env.context,
    makeRecord(env.guild, user, env.interaction.user, 'Clear history', reason));
  return `Deleted ${count} history record${count === 1 ? '' : 's'} for ${display(user)}. Active mute deadlines are retained.${sent ? '' : ' The configured log channel could not be updated.'}`;
}));

module.exports = { commands, ready, init, tick };

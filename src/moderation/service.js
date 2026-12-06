'use strict';

const { EmbedBuilder, PermissionFlagsBits: P } = require('discord.js');
const { ModerationError, configuredGuild, display, truncate, assertMuteRoleRemoval } = require('./core');
const { getStore, closeStore } = require('./store');
const { assertStaffAudience } = require('../administration/common');

const locks = new Map();
async function exclusive(key, action) {
  const previous = locks.get(key) || Promise.resolve();
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const current = previous.catch(() => {}).then(() => gate);
  locks.set(key, current);
  await previous.catch(() => {});
  try { return await action(); }
  finally {
    release();
    if (locks.get(key) === current) locks.delete(key);
  }
}

function makeRecord(guild, target, actor, type, reason, extra = {}) {
  const now = new Date();
  return {
    serverID: guild.id,
    ...(extra.channelID ? { channelName: target.name || target.id } : { userID: target.id, userName: target.username || target.id }),
    mod: display(actor), moderatorID: actor.id, type, reason,
    date: `${String(now.getUTCMonth() + 1).padStart(2, '0')}/${String(now.getUTCDate()).padStart(2, '0')}/${now.getUTCFullYear()}`,
    createdAt: now, ...extra,
  };
}

function logEmbed(record) {
  const embed = new EmbedBuilder().setTitle(record.type).setColor(0x5865f2)
    .addFields(
      record.channelID ? { name: 'Target channel', value: truncate(`${record.channelName || 'Channel'} (${record.channelID})`, 1024) } :
        { name: 'Target', value: truncate(`${record.userName} (${record.userID})`, 1024) },
      { name: 'Moderator', value: truncate(`${record.mod} (${record.moderatorID || 'automatic'})`, 1024) },
      { name: 'Reason', value: truncate(record.reason, 1024) || 'No reason recorded.' },
    ).setTimestamp(record.createdAt || new Date());
  if (record.duration) embed.addFields({ name: 'Duration', value: `${record.duration / 1000}s` });
  return embed;
}

async function sendLog(guild, context, record) {
  const id = context.config.channel?.logs;
  if (!id) return true;
  try {
    const channel = await guild.channels.fetch(id, { force: true });
    if (channel?.guild?.id !== guild.id || !channel.isTextBased() || !channel.send) return false;
    const support = context.config.role?.support;
    const supportIDs = Array.isArray(support) ? support : [support].filter(Boolean);
    const bot = await guild.members.fetchMe({ force: true });
    await assertStaffAudience(guild, channel, bot.id, supportIDs,
      [P.Administrator, P.MoveMembers, P.ManageGuild, P.ModerateMembers, P.BanMembers, P.KickMembers]);
    await channel.send({ embeds: [logEmbed(record)], allowedMentions: { parse: [] } });
    return true;
  } catch { return false; }
}

async function recordAction(store, guild, context, record) {
  const warnings = [];
  if (context.db) {
    const outbox = require('./case-outbox');
    let saved;
    try { saved = outbox.prepare(record); }
    catch { warnings.push('The action completed, but its case has invalid details and could not be saved.'); }
    let pending;
    if (saved) {
      try { pending = outbox.enqueue(context.db, saved); }
      catch {
        try { await store.append(saved); }
        catch { warnings.push('The action completed, but its case could not be saved.'); }
      }
    }
    if (pending) {
      try { await outbox.deliver(context, pending.id, store); }
      catch { warnings.push('The action completed. Its history was saved locally and will be retried.'); }
    }
  } else {
    try { await store.append(record); }
    catch { warnings.push('The action completed, but its history could not be saved.'); }
  }
  if (!await sendLog(guild, context, record)) warnings.push('The configured log channel could not be updated.');
  return warnings.length ? ` ${warnings.join(' ')}` : '';
}

async function processDueMutes(client, context, store, now = new Date()) {
  const guildIDs = [...client.guilds.cache.keys()].filter(id => configuredGuild(context.config, id));
  if (!guildIDs.length) return;
  if (typeof store.getMuteExpiry !== 'function' || typeof store.appendMuteExpiry !== 'function') {
    throw new ModerationError('The moderation store must support persistent expiry cursors before mute expiry can run.');
  }
  const due = await store.dueMutes(guildIDs, now);
  for (const record of due) {
    // Check again even when an injected store returns an invalid or stale record.
    if (!guildIDs.includes(record.serverID)) continue;
    try { await exclusive(`member:${record.serverID}:${record.userID}`, async () => {
      const current = await store.getMute(record.serverID, record.userID);
      if (!current || current.serverID !== record.serverID || current.userID !== record.userID ||
          !Number.isFinite(new Date(current.expiresAt).getTime()) || new Date(current.expiresAt) > now) return;
      const guild = client.guilds.cache.get(record.serverID);
      if (!guild || !configuredGuild(context.config, guild.id) || guild.available === false) return;
      const savedExpiry = await store.getMuteExpiry(current);
      if (savedExpiry) {
        // The Discord action and case already completed before an interrupted cleanup.
        await store.removeMute(guild.id, current.userID, current);
        await sendLog(guild, context, savedExpiry);
        return;
      }
      if (current.recovery && typeof store.setMuteRecovery !== 'function') {
        throw new ModerationError('The moderation store must support saved mute recovery before expiry can run.');
      }
      let member;
      try { member = await guild.members.fetch({ user: record.userID, force: true }); }
      catch (error) { if (Number(error.code) !== 10007) throw error; }
      if (member && member.guild?.id !== guild.id) return;
      const roleID = current.recovery ? current.recovery.roleID : current.kind === 'role' && current.roleID;
      if (member && roleID && member.roles.cache.has(roleID)) {
        if (current.recovery?.roleBlocked) {
          throw new ModerationError(`Removal of role ${roleID} from member ${current.userID} was not authorized. Verify permissions and use /unmute again, or remove the role in Discord.`);
        }
        const role = await guild.roles.fetch(roleID, { force: true });
        const bot = await guild.members.fetchMe({ force: true });
        if (member.id === guild.ownerId || member.id === bot.id ||
            bot.roles.highest.comparePositionTo(member.roles.highest) <= 0) {
          throw new ModerationError('The bot must be above the member and cannot unmute the server owner or itself.');
        }
        await assertMuteRoleRemoval(guild, bot, bot, role, context.config, current);
        await member.roles.remove(roleID, 'Mute expired');
      }
      if (current.recovery?.roleID) {
        const remaining = { ...current.recovery };
        delete remaining.roleID;
        delete remaining.roleBlocked;
        await store.setMuteRecovery(current, remaining);
        current.recovery = remaining;
      }
      if (current.recovery?.timeoutUntil && member?.communicationDisabledUntilTimestamp > now.getTime() &&
          member.communicationDisabledUntilTimestamp === new Date(current.recovery.timeoutUntil).getTime()) {
        // A failed manual timeout removal remains tracked until Discord expires it.
        // Never retry a timeout clear against a subsequently replaced timeout.
        return;
      }
      // Discord expires native timeouts itself. Never clear a newer timeout set outside the bot.
      const laterTimeout = member?.communicationDisabledUntilTimestamp > now.getTime() &&
        (current.recovery || current.kind === 'timeout' && member.communicationDisabledUntilTimestamp > new Date(current.expiresAt).getTime() + 1000);
      let expired = makeRecord(guild, { id: current.userID, username: current.userName },
        client.user, laterTimeout ? 'Mute expired' : 'Unmute',
        laterTimeout ? 'Saved mute expired; a different Discord timeout remains active.' : 'Mute expired');
      // Keep the deadline for retry when saving the expiry fails.
      expired = await store.appendMuteExpiry(current, expired);
      await store.removeMute(guild.id, current.userID, current);
      await sendLog(guild, context, expired);
    }); } catch (error) {
      console.error(error instanceof ModerationError
        ? `Saved mute for member ${record.userID}, role ${record.roleID || 'none'} needs review: ${error.message}`
        : 'A saved mute could not be expired; it will be retried.');
    }
  }
}

const running = new WeakMap();
async function ready(client, context) {
  if (running.has(client)) return running.get(client);
  if (!context.config?.client?.database && !context.moderationStore) return;
  let active;
  function sweep() {
    if (active) return active;
    active = getStore(context).then(store => processDueMutes(client, context, store))
      .catch(() => console.error('Moderation expiry check failed; pending mutes will be retried.'))
      .finally(() => { active = null; });
    return active;
  }
  const timer = setInterval(sweep, 15000);
  timer.unref?.();
  const handle = { async stop() {
    clearInterval(timer);
    running.delete(client);
    await active;
    await closeStore(context);
  } };
  running.set(client, handle);
  await sweep();
  return handle;
}

module.exports = { exclusive, makeRecord, logEmbed, sendLog, recordAction, processDueMutes, ready };

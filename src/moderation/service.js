'use strict';

const { EmbedBuilder } = require('discord.js');
const { configuredGuild, display, truncate } = require('./core');
const { getStore, closeStore } = require('./store');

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

function makeRecord(guild, user, actor, type, reason, extra = {}) {
  const now = new Date();
  return {
    serverID: guild.id, userID: user.id, userName: user.username || user.id,
    mod: display(actor), moderatorID: actor.id, type, reason,
    date: `${String(now.getUTCMonth() + 1).padStart(2, '0')}/${String(now.getUTCDate()).padStart(2, '0')}/${now.getUTCFullYear()}`,
    createdAt: now, ...extra,
  };
}

function logEmbed(record) {
  const embed = new EmbedBuilder().setTitle(record.type).setColor(0x5865f2)
    .addFields(
      { name: 'Target', value: truncate(`${record.userName} (${record.userID})`, 1024) },
      { name: 'Moderator', value: truncate(`${record.mod} (${record.moderatorID || 'automatic'})`, 1024) },
      { name: 'Reason', value: truncate(record.reason, 1024) || 'No reason recorded.' },
    ).setTimestamp(record.createdAt || new Date());
  if (record.channelID) embed.addFields({ name: 'Channel', value: record.channelID });
  if (record.duration) embed.addFields({ name: 'Duration', value: `${record.duration / 1000}s` });
  return embed;
}

async function sendLog(guild, context, record) {
  const id = context.config.channel?.logs;
  if (!id) return true;
  try {
    const channel = await guild.channels.fetch(id);
    if (channel?.guild?.id !== guild.id || !channel.isTextBased() || !channel.send) return false;
    await channel.send({ embeds: [logEmbed(record)], allowedMentions: { parse: [] } });
    return true;
  } catch { return false; }
}

async function recordAction(store, guild, context, record) {
  const warnings = [];
  try { await store.append(record); }
  catch { warnings.push('The action completed, but its history could not be saved.'); }
  if (!await sendLog(guild, context, record)) warnings.push('The configured log channel could not be updated.');
  return warnings.length ? ` ${warnings.join(' ')}` : '';
}

async function processDueMutes(client, context, store, now = new Date()) {
  const guildIDs = [...client.guilds.cache.keys()].filter(id => configuredGuild(context.config, id));
  if (!guildIDs.length) return;
  const due = await store.dueMutes(guildIDs, now);
  for (const record of due) {
    // Check again even when an injected store returns an invalid or stale record.
    if (!guildIDs.includes(record.serverID)) continue;
    try { await exclusive(`member:${record.serverID}:${record.userID}`, async () => {
      const current = await store.getMute(record.serverID, record.userID);
      if (!current || new Date(current.expiresAt) > now) return;
      const guild = client.guilds.cache.get(record.serverID);
      if (!guild || !configuredGuild(context.config, guild.id) || guild.available === false) return;
      let member;
      try { member = await guild.members.fetch({ user: record.userID, force: true }); }
      catch (error) { if (Number(error.code) !== 10007) throw error; }
      if (member && member.guild?.id !== guild.id) return;
      if (member && current.kind === 'role' && member.roles.cache.has(current.roleID)) {
        await member.roles.remove(current.roleID, 'Mute expired');
      }
      // Discord expires native timeouts itself. Never clear a newer timeout set outside the bot.
      const laterTimeout = current.kind === 'timeout' && member?.communicationDisabledUntilTimestamp > new Date(current.expiresAt).getTime() + 1000;
      const expired = makeRecord(guild, { id: record.userID, username: record.userName },
        client.user, laterTimeout ? 'Mute expired' : 'Unmute',
        laterTimeout ? 'Saved mute expired; a later Discord timeout remains active.' : 'Mute expired');
      // Keep the deadline for retry when saving the expiry fails.
      await store.append(expired);
      await store.removeMute(guild.id, record.userID);
      await sendLog(guild, context, expired);
    }); } catch {
      console.error('A saved mute could not be expired; it will be retried.');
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

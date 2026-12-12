'use strict';
const { ChannelType } = require('discord.js');
const { P, fail, home, operator, bot } = require('../automation/safety');
const { state, store } = require('./store');
const MASK = P.ViewChannel | P.ReadMessageHistory;
async function textChannel(guild, id, actor = null, restoring = false) {
  const channel = await guild.channels.fetch(id, { force: true });
  if (!channel) throw Object.assign(new Error('Channel unavailable'), { code: 10003 });
  if (channel.guildId !== guild.id || ![ChannelType.GuildText, ChannelType.GuildAnnouncement].includes(channel.type)) fail('The linked text channel is unavailable.');
  const me = await bot(guild);
  if (!channel.permissionsFor(me)?.has(restoring ? [P.ViewChannel, P.ManageRoles] : [P.ViewChannel, P.ReadMessageHistory, P.ManageChannels, P.ManageRoles])) {
    fail(restoring ? 'The bot needs View Channel and Manage Roles permissions to restore access.'
      : 'The bot needs View Channel, Read Message History, Manage Channels and Manage Roles permissions in the text channel.');
  }
  if (actor && !channel.permissionsFor(actor)?.has([P.ViewChannel, P.ManageChannels, P.ManageRoles])) fail('The configuring member needs View Channel, Manage Channels and Manage Roles in the linked text channel.');
  return channel;
}
async function manageDestination(guild, id, actor) {
  let channel;
  try { channel = await guild.channels.fetch(id, { force: true }); } catch (error) { if (error.code === 10003) return; throw error; }
  if (!channel) return;
  if (channel.guildId !== guild.id || !channel.permissionsFor(actor)?.has([P.ViewChannel, P.ManageChannels, P.ManageRoles])) fail('The configuring member needs View Channel, Manage Channels and Manage Roles to remove this link.');
}
async function authorize(guild, link) {
  const actor = await operator(guild, link.actor_id, P.ManageChannels);
  if (actor.user.bot) fail('Bots cannot configure voice links.');
  const voice = await guild.channels.fetch(link.voice_id, { force: true });
  if (!voice || voice.guildId !== guild.id || ![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voice.type)) fail('The linked voice channel is unavailable.');
  if (!voice.permissionsFor(actor)?.has([P.ViewChannel, P.ManageChannels]) || !voice.permissionsFor(await bot(guild))?.has(P.ViewChannel)) fail('The configuring member needs View Channel and Manage Channels in the voice channel. Zetacord needs View Channel there.');
  const text = await textChannel(guild, link.text_id, actor);
  if (!text.permissionOverwrites.cache.get(guild.id)?.deny.has(P.ViewChannel)) fail('The linked text channel must explicitly deny View Channel to @everyone.');
  return { actor, voice, text };
}
function connected(guild, user, voice) { return guild.voiceStates.cache.get(user)?.channelId === voice; }
function enabled(db, link) { const live = store(db).link(link.guild_id, link.voice_id); return Boolean(live?.enabled && live.text_id === link.text_id && live.actor_id === link.actor_id); }
function prior(row, permission) { return (BigInt(row.before_allow) & permission) !== 0n ? true : (BigInt(row.before_deny) & permission) !== 0n ? false : null; }
async function restore(guild, row, context) {
  const db = store(context.db); db.restoring(row);
  try {
    const channel = await textChannel(guild, row.text_id, null, true), current = channel.permissionOverwrites.cache.get(row.user_id);
    if (!current) { db.forget(row); return; }
    // Restore only the two owned permission bits. Preserve unrelated administrator edits.
    const allow = (current.allow.bitfield & ~MASK) | (BigInt(row.before_allow) & MASK);
    const deny = (current.deny.bitfield & ~MASK) | (BigInt(row.before_deny) & MASK);
    if (!row.existed && allow === 0n && deny === 0n) await channel.permissionOverwrites.delete(row.user_id, 'Voice text link ended');
    else await channel.permissionOverwrites.edit(row.user_id, { ViewChannel: prior(row, P.ViewChannel), ReadMessageHistory: prior(row, P.ReadMessageHistory) }, { reason: 'Restore access before voice text link', type: 1 });
    db.forget(row);
  } catch (error) {
    if (error.code === 10003) { db.forget(row); return; }
    db.error('access', row, error);
  }
}
async function grant(guild, link, userId, context) {
  const db = store(context.db);
  let entry = db.entry(guild.id, link.text_id, userId);
  try {
    const member = await guild.members.fetch({ user: userId, force: true });
    if (member.user.bot || member.id === context.client.user.id || member.id === guild.ownerId || member.permissions.has(P.Administrator) || !connected(guild, userId, link.voice_id)) return;
    const { voice, text } = await authorize(guild, link);
    if (!voice.permissionsFor(member)?.has([P.ViewChannel, P.Connect])) return;
    if (!enabled(context.db, link) || !connected(guild, userId, link.voice_id)) return;
    if (!entry) {
      if (db.access(guild.id).length >= 1000 || db.access(guild.id).filter(row => row.text_id === text.id).length >= 200) fail('Voice link access limit reached. Existing access will still be restored.');
      // Durable intent must precede the Discord request, including ambiguous network failures.
      entry = db.capture(link, userId, text.permissionOverwrites.cache.get(userId));
    }
    if (entry.state === 'restore') return;
    if (!enabled(context.db, link) || !connected(guild, userId, link.voice_id)) return;
    await text.permissionOverwrites.edit(userId, { ViewChannel: true, ReadMessageHistory: true }, { reason: 'Member joined linked voice channel', type: 1 });
    db.active(entry);
  } catch (error) { db.error('link', link, error); if (entry) db.error('access', entry, error); }
}
async function pass(guild, context) {
  const db = store(context.db), authorized = new Map();
  // Validate configuration before any new grants. Revoked authority triggers restoration.
  for (const link of db.links(guild.id)) {
    if (!link.enabled) continue;
    try { await authorize(guild, link); authorized.set(link.voice_id, link); context.db.prepare('UPDATE voice_text_links SET last_error=NULL WHERE guild_id=? AND voice_id=?').run(guild.id, link.voice_id); }
    catch (error) { db.error('link', link, error); }
  }
  const runtime = state(context.db);
  const pending = db.access(guild.id).filter(row => {
    const link = authorized.get(row.voice_id);
    return row.state === 'restore' || !link || link.text_id !== row.text_id || !connected(guild, row.user_id, row.voice_id);
  });
  const count = Math.min(50, pending.length);
  for (let index = 0; index < count; index++) await restore(guild, pending[((runtime.restoreCursor ?? 0) + index) % pending.length], context);
  runtime.restoreCursor = pending.length ? ((runtime.restoreCursor ?? 0) + count) % pending.length : 0;
  for (const link of db.links(guild.id).filter(row => !row.enabled)) {
    if (!db.access(guild.id).some(row => row.voice_id === link.voice_id)) context.db.prepare('DELETE FROM voice_text_links WHERE guild_id=? AND voice_id=? AND enabled=0').run(guild.id, link.voice_id);
  }
  // Restoration has priority for any user or text channel with pending restores, without freezing unrelated links.
  const unresolved = db.access(guild.id).filter(row => row.state === 'restore' || !authorized.has(row.voice_id) || !connected(guild, row.user_id, row.voice_id));
  const blockedUsers = new Set(unresolved.map(row => row.user_id));
  const blockedTexts = new Set(unresolved.map(row => row.text_id));
  const candidates = [];
  for (const link of authorized.values()) {
    if (blockedTexts.has(link.text_id)) continue;
    for (const [userId, voice] of guild.voiceStates.cache) {
      if (voice.channelId !== link.voice_id || blockedUsers.has(userId)) continue;
      if (db.entry(guild.id, link.text_id, userId)?.state === 'active') continue;
      candidates.push([link, userId]);
    }
  }
  const grants = Math.min(50 - count, candidates.length);
  for (let index = 0; index < grants; index++) {
    const [link, user] = candidates[((runtime.grantCursor ?? 0) + index) % candidates.length];
    await grant(guild, link, user, context);
  }
  runtime.grantCursor = candidates.length ? ((runtime.grantCursor ?? 0) + grants) % candidates.length : 0;

}
async function reconcile(guild, context) {
  if (!home(guild, context)) return;
  const runtime = state(context.db); runtime.dirty = true;
  if (runtime.running) return runtime.running;
  runtime.running = (async () => {
    try {
      // Coalesce gateway bursts, with a bounded follow-up for a move during an API request.
      for (let n = 0; n < 2 && runtime.dirty; n++) { runtime.dirty = false; await pass(guild, context); }
    } finally { runtime.running = null; }
  })();
  return runtime.running;
}
async function tick(client, context) {
  const guild = client.guilds.cache.get(context.config.server.id) ?? await client.guilds.fetch(context.config.server.id);
  if (guild) await reconcile(guild, context);
}
async function voiceStateUpdate(before, after, context) {
  if (before.channelId !== after.channelId) await reconcile(after.guild, context);
}
module.exports = { authorize, manageDestination, reconcile, tick, ready: tick, voiceStateUpdate, MASK, prior };

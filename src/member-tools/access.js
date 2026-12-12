const { PermissionFlagsBits: P, ChannelType, OverwriteType } = require('discord.js');
const { fail } = require('./store');

const STAFF_BITS = [
  P.Administrator, P.ManageGuild, P.ModerateMembers, P.ManageChannels,
  P.ManageMessages, P.BanMembers, P.KickMembers, P.MoveMembers,
];
function isStaffSubject(subject, botId, ownerId) {
  if (!subject) return false;
  if (subject.id === botId || subject.id === ownerId || subject.tags?.botId === botId) return true;
  return STAFF_BITS.some(bit => subject.permissions?.has?.(bit));
}

async function isStaffOnlyChannel(guild, channel, botId) {
  if (!channel || channel.type !== ChannelType.GuildText) return false;
  const everyone = guild.roles?.everyone;
  if (!everyone || has(channel, everyone, P.ViewChannel)) return false;
  const roles = guild.roles?.fetch ? await guild.roles.fetch().catch(() => null) : null;
  if (roles) {
    for (const [roleId, role] of roles.entries()) {
      const id = role?.id ?? roleId;
      if (id === everyone.id || id === guild.id) continue;
      if (!isStaffSubject(role, botId, guild.ownerId) && has(channel, role, P.ViewChannel)) return false;
    }
  }
  for (const overwrite of channel.permissionOverwrites?.cache?.values?.() || []) {
    if (!overwrite.allow?.has?.(P.ViewChannel)) continue;
    if (overwrite.type === OverwriteType.Role) {
      const role = roles?.get(overwrite.id);
      if (!role || overwrite.id === everyone.id || overwrite.id === guild.id || !isStaffSubject(role, botId, guild.ownerId)) {
        return false;
      }
    } else if (overwrite.type === OverwriteType.Member) {
      if (overwrite.id === botId || overwrite.id === guild.ownerId) continue;
      const member = await freshMember(guild, overwrite.id);
      if (!isStaffSubject(member, botId, guild.ownerId)) return false;
    } else {
      return false;
    }
  }
  return true;
}

async function freshChannel(guild, id) {
  try { return await guild.channels.fetch(id, { force: true }); } catch { return null; }
}

async function freshMember(guild, id) {
  try { return await guild.members.fetch({ user: id, force: true }); } catch { return null; }
}

function has(channel, member, ...permissions) {
  const effective = member && channel?.permissionsFor(member);
  return Boolean(effective && permissions.every(p => effective.has(p)));
}

// Conservative: deny any restricted view/history overwrite, all threads and NSFW.
// Starboard copies content, so an uncertain audience must never pass this gate.
function publicText(channel) {
  if (!channel || channel.type !== ChannelType.GuildText || channel.nsfw) return false;
  const everyone = channel.guild.roles.everyone;
  if (!has(channel, everyone, P.ViewChannel, P.ReadMessageHistory)) return false;
  for (const overwrite of channel.permissionOverwrites.cache.values()) {
    if (overwrite.deny.has(P.ViewChannel) || overwrite.deny.has(P.ReadMessageHistory)) return false;
  }
  return true;
}

async function canRead(channel, member) {
  if (!has(channel, member, P.ViewChannel, P.ReadMessageHistory)) return false;
  if (channel.isThread?.()) {
    const parent = await freshChannel(channel.guild, channel.parentId);
    if (!has(parent, member, P.ViewChannel, P.ReadMessageHistory)) return false;
    if (channel.type === ChannelType.PrivateThread && !has(channel, member, P.ManageThreads)) {
      try { if (!await channel.members.fetch(member.id)) return false; } catch { return false; }
    }
  }
  return true;
}

async function administrator(i) {
  const member = await freshMember(i.guild, i.user.id);
  if (!member?.permissions.has(P.ManageGuild)) fail('Manage Server permission is required.');
  return member;
}

async function managedChannel(i, channelId, permissions = []) {
  const actor = await administrator(i);
  const channel = await freshChannel(i.guild, channelId);
  const bot = await freshMember(i.guild, i.client.user.id);
  if (!channel || !has(channel, actor, P.ViewChannel, P.ManageChannels)) {
    fail('You need View Channel and Manage Channels in the selected channel.');
  }
  if (!has(channel, bot, P.ViewChannel, ...permissions)) fail('Zetacord lacks the required channel permissions.');
  return channel;
}

async function staffDestination(guild, id, botId) {
  const channel = await freshChannel(guild, id);
  if (!await isStaffOnlyChannel(guild, channel, botId)) return null;
  const bot = await freshMember(guild, botId);
  return has(channel, bot, P.ViewChannel, P.SendMessages, P.EmbedLinks) ? channel : null;
}

module.exports = { freshChannel, freshMember, has, publicText, canRead, administrator, managedChannel, staffDestination, isStaffOnlyChannel };

const { PermissionFlagsBits: P, ChannelType } = require('discord.js');
const { fail } = require('./store');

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
  if (!channel || channel.type !== ChannelType.GuildText) return null;
  if (has(channel, guild.roles.everyone, P.ViewChannel)) return null;
  const bot = await freshMember(guild, botId);
  return has(channel, bot, P.ViewChannel, P.SendMessages, P.EmbedLinks) ? channel : null;
}

module.exports = { freshChannel, freshMember, has, publicText, canRead, administrator, managedChannel, staffDestination };

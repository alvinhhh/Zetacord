const { ChannelType } = require('discord.js');
const labels = {
  members: 'Members',
  humans: 'People',
  bots: 'Bots',
  channels: 'Channels',
  text: 'Text channels',
  voice: 'Voice channels',
  categories: 'Categories',
  roles: 'Roles',
  role: 'Role members',
  boosts: 'Boosts',
  tier: 'Boost level',
  emojis: 'Emojis',
  stickers: 'Stickers',
};
const choices = Object.entries(labels).map(([value, name]) => ({ name, value }));
async function metric(kind, guild, roleId, snapshot) {
  function load(key, get) {
    return (snapshot[key] ??= get());
  }
  if (kind === 'members') return guild.memberCount;
  if (['humans', 'bots', 'role'].includes(kind)) {
    const members = await load('members', () => guild.members.fetch());
    if (kind === 'role') return members.filter((m) => m.roles.cache.has(roleId)).size;
    return members.filter((m) => m.user.bot === (kind === 'bots')).size;
  }
  if (kind === 'roles') return (await load('roles', () => guild.roles.fetch())).size;
  if (['channels', 'text', 'voice', 'categories'].includes(kind)) {
    const channels = await load('channels', () => guild.channels.fetch());
    if (kind === 'channels') return channels.size;
    const types =
      kind === 'text'
        ? [ChannelType.GuildText, ChannelType.GuildAnnouncement]
        : kind === 'voice'
          ? [ChannelType.GuildVoice, ChannelType.GuildStageVoice]
          : [ChannelType.GuildCategory];
    return channels.filter((c) => c && types.includes(c.type)).size;
  }
  if (kind === 'boosts') return guild.premiumSubscriptionCount ?? 0;
  if (kind === 'tier') return Number(guild.premiumTier);
  if (kind === 'emojis') return (await guild.emojis.fetch()).size;
  if (kind === 'stickers') return (await guild.stickers.fetch()).size;
}
function counterName(kind, value, style) {
  if (!Number.isFinite(value)) return null;
  const notation = style?.notation || 'plain';
  const count =
    notation === 'plain'
      ? String(value)
      : new Intl.NumberFormat('en-US', {
          notation: notation === 'compact' ? 'compact' : 'standard',
          maximumFractionDigits: 1,
        }).format(value);
  return (style?.template || labels[kind] + ': {count}').replaceAll('{count}', count).slice(0, 100);
}
module.exports = { choices, metric, counterName };

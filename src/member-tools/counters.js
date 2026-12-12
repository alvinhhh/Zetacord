const { ChannelType } = require('discord.js');
const { request } = require('../feeds/providers');
const { fail } = require('./store');
const { clip } = require('../engagement/display');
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
  'github-stars': 'GitHub stars',
  'steam-players': 'Steam players',
  'bluesky-followers': 'Bluesky followers',
  'youtube-subs': 'YouTube subscribers',
};
const choices = Object.entries(labels).map(([value, name]) => ({ name, value }));
const sourcePatterns = {
  'github-stars': /^[a-z0-9][a-z0-9-]{0,38}\/[a-z0-9_][a-z0-9._-]{0,99}$/i,
  'steam-players': /^[1-9]\d{0,9}$/,
  'bluesky-followers': /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i,
  'youtube-subs': /^UC[\w-]{22}$/,
};
function validateSource(kind, source, env = process.env) {
  if (!Object.hasOwn(sourcePatterns, kind)) {
    if (source) fail('This counter uses Discord data. Leave source empty.');
    return;
  }
  if (typeof source !== 'string' || source.length > 150 || !sourcePatterns[kind].test(source)) {
    const hints = {
      'github-stars': 'Use `owner/repository` without the GitHub URL.',
      'steam-players': 'Enter the numeric Steam app ID, such as `440`.',
      'bluesky-followers': 'Enter a handle without @, such as `name.bsky.social`.',
      'youtube-subs': 'Enter the 24-character YouTube channel ID beginning with `UC`.',
    };
    fail(`Enter a valid public source for ${labels[kind]}. ${hints[kind]}`);
  }
  if (kind === 'youtube-subs' && !env.YOUTUBE_DATA_API_KEY) fail('Configure YOUTUBE_DATA_API_KEY for subscriber counts.');
}
function counterKey(kind, slot) {
  if (!Object.hasOwn(labels, kind)) fail('Unknown counter kind.');
  if (!slot) return kind;
  if (!/^[a-z0-9-]{1,20}$/.test(slot)) fail('Use up to 20 lowercase letters, digits or hyphens for the slot.');
  return kind + ':' + slot;
}
async function externalMetric(kind, source, env = process.env, read = request) {
  validateSource(kind, source, env);
  let value;
  if (kind === 'github-stars') {
    value = JSON.parse(await read('https://api.github.com/repos/' + source, { headers: { 'User-Agent': 'Zetacord' } })).stargazers_count;
  } else if (kind === 'steam-players') {
    const data = JSON.parse(await read('https://api.steampowered.com/ISteamUserStats/GetNumberOfCurrentPlayers/v1/?appid=' + source));
    if (data.response?.result === 1) value = data.response.player_count;
  } else if (kind === 'bluesky-followers') {
    value = JSON.parse(await read('https://public.api.bsky.app/xrpc/app.bsky.actor.getProfile?actor=' + encodeURIComponent(source))).followersCount;
  } else if (kind === 'youtube-subs') {
    const data = JSON.parse(await read('https://www.googleapis.com/youtube/v3/channels?part=statistics&id=' + source, {
      headers: { 'X-Goog-Api-Key': env.YOUTUBE_DATA_API_KEY },
    }));
    const stats = data.items?.[0]?.statistics;
    if (stats?.hiddenSubscriberCount === false && /^\d+$/.test(stats.subscriberCount)) value = Number(stats.subscriberCount);
  }
  if (!Number.isSafeInteger(value) || value < 0) throw new Error('The provider did not supply a public count.');
  return value;
}
async function metric(kind, guild, roleId, snapshot, source) {
  function load(key, get) {
    return (snapshot[key] ??= get());
  }
  if (Object.hasOwn(sourcePatterns, kind)) return load(kind + ':' + source, () => externalMetric(kind, source));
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
  return clip((style?.template || labels[kind] + ': {count}').replaceAll('{count}', count), 100);
}
module.exports = { choices, metric, counterName, counterKey, validateSource, externalMetric };

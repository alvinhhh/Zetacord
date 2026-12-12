const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  SlashCommandBuilder,
  PermissionFlagsBits: P,
  MessageFlags,
  ChannelType,
  escapeMarkdown,
} = require('discord.js');
const { fail } = require('./administration/common');

const labels = {
  play: 'Play or queue a track or playlist',
  playtop: 'Queue music at the front',
  search: 'Search the music provider',
  join: 'Join your voice channel',
  leave: 'Disconnect and clear the queue',
  now: 'Show the current track',
  queue: 'View the queue',
  pause: 'Pause playback',
  resume: 'Resume playback',
  skip: 'Skip or vote to skip',
  skipto: 'Skip to a queue position',
  shuffle: 'Shuffle the queue',
  clear: 'Clear queued tracks',
  remove: 'Remove a queued track',
  move: 'Move a queued track',
  loop: 'Set repeat mode',
  volume: 'Set playback volume',
  seek: 'Seek to a time in seconds',
  filter: 'Choose an audio filter',
  like: 'Save or unsave the current track',
  liked: 'List your saved tracks',
  library: 'List server library tracks',
  history: 'Show recent tracks',
};
const data = new SlashCommandBuilder().setName('music').setDescription('Play music in a voice channel');
for (const [name, description] of Object.entries(labels))
  data.addSubcommand((s) => {
    s.setName(name).setDescription(description);
    if (['play', 'playtop', 'search'].includes(name)) {
      s.addStringOption((o) =>
        o
          .setName('query')
          .setDescription('Song title, playlist/track link (YouTube, Spotify, Apple Music), or prefix')
          .setRequired(true)
          .setMaxLength(300),
      );
      s.addStringOption((o) =>
        o
          .setName('source')
          .setDescription('Search provider when entering a song title')
          .addChoices(
            { name: 'YouTube', value: 'ytsearch' },
            { name: 'YouTube Music', value: 'ytmsearch' },
            { name: 'Spotify', value: 'spsearch' },
            { name: 'Apple Music', value: 'amsearch' },
            { name: 'SoundCloud', value: 'scsearch' },
          ),
      );
    }
    if (['remove', 'move', 'skipto', 'seek', 'volume', 'queue'].includes(name))
      s.addIntegerOption((o) =>
        o
          .setName('number')
          .setDescription(
            name === 'seek'
              ? 'Seconds'
              : name === 'volume'
                ? 'Volume (0–100)'
                : name === 'queue'
                  ? 'Page'
                  : 'Queue position',
          )
          .setRequired(!['queue', 'volume'].includes(name))
          .setMinValue(['volume', 'seek'].includes(name) ? 0 : 1),
      );
    if (name === 'move')
      s.addIntegerOption((o) =>
        o.setName('to').setDescription('New queue position').setRequired(true).setMinValue(1),
      );
    if (['loop', 'filter'].includes(name)) {
      const values = name === 'loop' ? ['off', 'track', 'queue'] : ['off', 'bass', 'nightcore'];
      s.addStringOption((o) =>
        o
          .setName('mode')
          .setDescription('Mode')
          .setRequired(true)
          .addChoices(...values.map((v) => ({ name: v, value: v }))),
      );
    }
    return s;
  });
data.addSubcommandGroup((group) => {
  group.setName('playlist').setDescription('Manage your saved playlists');
  for (const [name, description] of Object.entries({
    list: 'List your playlists',
    show: 'Show saved tracks',
    add: 'Save a search, link or library track',
    remove: 'Remove a saved track',
    play: 'Queue this playlist',
    delete: 'Delete this playlist',
  })) {
    group.addSubcommand((sub) => {
      sub.setName(name).setDescription(description);
      if (name !== 'list')
        sub.addStringOption((o) =>
          o.setName('list').setDescription('Playlist name').setRequired(true).setMaxLength(40),
        );
      if (name === 'add')
        sub.addStringOption((o) =>
          o
            .setName('query')
            .setDescription('Search, provider link or library track')
            .setRequired(true)
            .setMaxLength(300),
        );
      if (name === 'remove')
        sub.addIntegerOption((o) =>
          o.setName('position').setDescription('Track number').setRequired(true).setMinValue(1),
        );
      return sub;
    });
  }
  return group;
});
data.addSubcommand((s) =>
  s
    .setName('lyrics')
    .setDescription('Read lyrics for the playing track or a named library recording')
    .addStringOption((o) =>
      o.setName('track').setDescription('Library track name. Omit for the current song.').setMaxLength(100),
    ),
);

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS music_likes (guild TEXT,user TEXT,uri TEXT,title TEXT,PRIMARY KEY(guild,user,uri));
    CREATE TABLE IF NOT EXISTS music_playlists (id INTEGER PRIMARY KEY AUTOINCREMENT,guild TEXT,user TEXT,name TEXT COLLATE NOCASE,query TEXT);
    CREATE INDEX IF NOT EXISTS music_playlist_owner ON music_playlists(guild,user,name);
    CREATE TABLE IF NOT EXISTS music_history (id INTEGER PRIMARY KEY,guild TEXT,title TEXT)`);
}
let quizActiveCheck = () => false;
function setQuizCheck(fn) {
  quizActiveCheck = typeof fn === 'function' ? fn : () => false;
}
function isQuizActive(guildId) {
  return Boolean(guildId && quizActiveCheck(guildId));
}

const managers = new WeakMap();
const pinnedControllers = new Map();
async function ready(client, c) {
  if (!process.env.LAVALINK_URL || !process.env.LAVALINK_PASSWORD) return;
  const url = new URL(process.env.LAVALINK_URL);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid Lavalink endpoint');
  const { LavalinkManager } = require('lavalink-client');
  const manager = new LavalinkManager({
    nodes: [
      {
        id: 'audio',
        host: url.hostname,
        port: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
        secure: url.protocol === 'https:',
        authorization: process.env.LAVALINK_PASSWORD,
      },
    ],
    client: { id: client.user.id, username: client.user.username },
    autoSkip: true,
    sendToShard: (id, packet) => {
      if (id === c.config.server.id) client.guilds.cache.get(id)?.shard.send(packet);
    },
    playerOptions: {
      defaultSearchPlatform: c.config.integrations?.musicSearch || 'ytsearch',
      onEmptyQueue: { destroyAfterMs: 120000 },
      onDisconnect: { autoReconnect: false, destroyPlayer: true },
    },
  });
  manager.nodeManager.on('error', () => console.error('Audio server connection failed.'));
  manager.on('trackStart', (p, t) => {
    votes.delete(p);
    if (isQuizActive(p.guildId)) return;
    c.db.prepare('INSERT INTO music_history(guild,title) VALUES(?,?)').run(p.guildId, t.info.title);
    c.db
      .prepare(
        'DELETE FROM music_history WHERE guild=? AND id NOT IN (SELECT id FROM music_history WHERE guild=? ORDER BY id DESC LIMIT 50)',
      )
      .run(p.guildId, p.guildId);
  });
  const raw = (packet) => {
    if (packet.d?.guild_id === c.config.server.id)
      manager.sendRawData(packet).catch(() => console.error('Audio voice update failed.'));
  };
  client.on('raw', raw);
  managers.set(client, manager);
  async function stop() {
    client.off('raw', raw);
    managers.delete(client);
    await manager.nodeManager.disconnectAll(true, true).catch(() => {});
  }
  try {
    await manager.init({ id: client.user.id, username: client.user.username });
  } catch (error) {
    await stop();
    throw error;
  }
  return { stop };
}
const mediaHosts = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'www.youtube-nocookie.com',
  'youtu.be',
  'soundcloud.com',
  'www.soundcloud.com',
  'm.soundcloud.com',
  'on.soundcloud.com',
  'soundcloud.app.goo.gl',
  'open.spotify.com',
  'play.spotify.com',
  'spotify.link',
  'music.apple.com',
  'embed.music.apple.com',
  'geo.music.apple.com',
  'bandcamp.com',
  'vimeo.com',
  'www.vimeo.com',
  'twitch.tv',
  'www.twitch.tv',
  'm.twitch.tv',
]);
const searchSources = new Set(['ytsearch', 'ytmsearch', 'spsearch', 'amsearch', 'scsearch']);
const searchPrefixes = {
  yt: 'ytsearch',
  ytsearch: 'ytsearch',
  ytm: 'ytmsearch',
  ytmsearch: 'ytmsearch',
  sp: 'spsearch',
  spsearch: 'spsearch',
  am: 'amsearch',
  amsearch: 'amsearch',
  sc: 'scsearch',
  scsearch: 'scsearch',
};
const spotifyUriPattern = /^spotify:(?:user:[^:\s]+:)?(track|album|playlist|artist):([A-Za-z0-9]{22})$/i;
const spotifyUriIntentPattern = /^spotify:(?:user:|track:|album:|playlist:|artist:)/i;
const spotifyPathPattern = /^\/(?:intl-[a-z0-9-]{2,12}\/)?(?:embed\/)?(?:user\/[^/]+\/)?(track|album|playlist|artist)\/([A-Za-z0-9]{22})\/?$/i;
const appleMusicPathPattern = /^\/(?:([a-z]{2})\/)?(playlist|album|song|artist)(?:\/[^/]+)?\/([A-Za-z0-9._-]+)\/?$/i;
const searchPrefixPattern = /^(?:(ytsearch|ytmsearch|spsearch|amsearch|scsearch):(.*)|(yt|ytm|sp|am|sc):(\s*.+))$/i;

function parseSpotifyTarget(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'open.spotify.com') return null;
  const match = spotifyPathPattern.exec(url.pathname);
  if (!match) return null;
  return { type: match[1].toLowerCase(), id: match[2] };
}

function parseAppleMusicTarget(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'music.apple.com') return null;
  const match = appleMusicPathPattern.exec(url.pathname);
  if (!match) return null;
  const country = (match[1] || 'us').toLowerCase();
  const rawType = match[2].toLowerCase();
  const id = match[3];
  const songParam = url.searchParams.get('i');
  if (rawType === 'album' && songParam && /^\d+$/.test(songParam)) {
    return { country, type: 'song', id, songId: songParam };
  }
  return { country, type: rawType, id, songId: rawType === 'song' ? id : null };
}

function cleanSpace(text) {
  return String(text || '').replace(/[\u200e\u200f]/g, '').replace(/\s+/g, ' ').trim();
}

function decodeHtmlEntities(text) {
  return String(text || '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function parseSpotifyEmbed(html) {
  const match = /<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/.exec(html);
  if (!match) return { name: null, queries: [] };
  let data;
  try {
    data = JSON.parse(match[1]);
  } catch {
    return { name: null, queries: [] };
  }
  const entity = data?.props?.pageProps?.state?.data?.entity;
  if (!entity) return { name: null, queries: [] };
  const name = cleanSpace(entity.name) || null;
  if (entity.type === 'track') {
    const artists = Array.isArray(entity.artists)
      ? entity.artists.map((a) => cleanSpace(a?.name)).filter(Boolean).join(', ')
      : '';
    return { name, queries: name ? [artists ? `${artists} - ${name}` : name] : [] };
  }
  if (Array.isArray(entity.trackList)) {
    const queries = [];
    for (const item of entity.trackList) {
      if (queries.length >= 100) break;
      const title = cleanSpace(item?.title);
      const artists = cleanSpace(item?.subtitle);
      if (title) queries.push(artists ? `${artists} - ${title}` : title);
    }
    return { name, queries };
  }
  return { name, queries: [] };
}

function parseAppleMusicPage(html, target) {
  const rawTitle = decodeHtmlEntities(cleanSpace(/<title>([^<]+)<\/title>/i.exec(html)?.[1] || ''));
  let name = rawTitle
    .replace(/\s*[-–—]\s*(?:Playlist|Album|Song|Artist)[\s\S]*$/i, '')
    .replace(/\s*[-–—]\s*Apple Music$/i, '')
    .trim() || null;

  const serialized = /<script[^>]*id="serialized-server-data"[^>]*>([\s\S]*?)<\/script>/i.exec(html);
  const songs = [];
  const seenIds = new Set();
  if (serialized) {
    try {
      const data = JSON.parse(serialized[1]);
      const walk = (node) => {
        if (!node || typeof node !== 'object' || songs.length >= 100) return;
        if (Array.isArray(node)) {
          for (const item of node) walk(item);
          return;
        }
        if (node.contentDescriptor?.kind === 'song' && typeof node.title === 'string') {
          const songId = String(node.contentDescriptor?.identifiers?.storeAdamID || '');
          if (songId && !seenIds.has(songId)) {
            seenIds.add(songId);
            const subtitleArtist = Array.isArray(node.subtitleLinks) && node.subtitleLinks.length
              ? node.subtitleLinks.map((l) => cleanSpace(l?.title)).filter(Boolean).join(', ')
              : '';
            const directArtist = typeof node.artistName === 'string' ? cleanSpace(node.artistName) : '';
            const artist = target?.type === 'artist' ? (name || directArtist) : (directArtist || subtitleArtist);
            songs.push({ id: songId, title: cleanSpace(node.title), artist });
          }
        }
        for (const value of Object.values(node)) walk(value);
      };
      walk(data);
    } catch {}
  }

  if (target?.type === 'song') {
    const matched = target.songId ? songs.find((s) => s.id === target.songId) : songs[0];
    const titleArtist = /by\s+(.+?)\s*[-–—]\s*Apple Music$/i.exec(rawTitle)?.[1]?.trim() || '';
    const title = matched?.title || name;
    const artist = matched?.artist || titleArtist;
    return { name: title || null, queries: title ? [artist ? `${artist} - ${title}` : title] : [] };
  }

  if (songs.length) {
    return {
      name,
      queries: songs.map((s) => (s.artist ? `${s.artist} - ${s.title}` : s.title)).filter(Boolean),
    };
  }

  const ldPattern = /<script[^>]*type="application\/ld\+json"[^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch;
  while ((ldMatch = ldPattern.exec(html)) !== null) {
    try {
      const ld = JSON.parse(ldMatch[1]);
      if (typeof ld?.name === 'string' && !name) name = cleanSpace(ld.name);
      if (Array.isArray(ld?.track) && ld.track.length) {
        const queries = [];
        for (const entry of ld.track) {
          if (queries.length >= 100) break;
          const title = cleanSpace(entry?.name);
          const artist = cleanSpace(entry?.byArtist?.name || '');
          if (title) queries.push(artist ? `${artist} - ${title}` : title);
        }
        if (queries.length) return { name, queries };
      }
    } catch {}
  }
  return { name, queries: [] };
}

async function fetchPageText(url, fetchImpl = fetch, maxBytes = 2 * 1024 * 1024, redirect = 'error', allowedHost = null) {
  const res = await fetchImpl(url, {
    redirect,
    signal: AbortSignal.timeout(10000),
    headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' },
  });
  if (!res.ok) return null;
  if (allowedHost && res.url) {
    try {
      const finalUrl = new URL(res.url);
      if (finalUrl.protocol !== 'https:' || finalUrl.hostname !== allowedHost) return null;
    } catch {
      return null;
    }
  }
  const length = Number(res.headers?.get?.('content-length') || 0);
  if (length > maxBytes) return null;
  const html = await res.text();
  if (html.length > maxBytes) return null;
  return html;
}

async function fetchSpotifyMetadata(target, fetchImpl = fetch) {
  const html = await fetchPageText(`https://open.spotify.com/embed/${target.type}/${target.id}`, fetchImpl);
  return html ? parseSpotifyEmbed(html) : { name: null, queries: [] };
}

async function fetchAppleMusicMetadata(target, fetchImpl = fetch) {
  const pagePath = target.type === 'song' && target.songId && target.id !== target.songId
    ? `${target.country}/album/${target.id}?i=${target.songId}`
    : `${target.country}/${target.type}/${target.id}`;
  const html = await fetchPageText(
    `https://music.apple.com/${pagePath}`,
    fetchImpl,
    3 * 1024 * 1024,
    'follow',
    'music.apple.com',
  );
  return html ? parseAppleMusicPage(html, target) : { name: null, queries: [] };
}

// Keep the requested service alongside a mirrored track without rewriting its playback metadata.
const mirrorSources = new WeakMap();
async function resolveMetadataFallback(searchFn, metadata, isTrack, requester, service) {
  if (!metadata?.queries?.length) return null;
  const limit = isTrack ? 1 : metadata.queries.length;
  const resolved = new Array(limit);
  let cursor = 0;
  async function worker() {
    while (cursor < limit) {
      const idx = cursor++;
      const text = metadata.queries[idx];
      for (const source of ['ytmsearch', 'ytsearch']) {
        try {
          const hit = await searchFn({ query: text, source }, requester);
          if (hit && hit.loadType !== 'error' && hit.tracks?.length) {
            resolved[idx] = hit.tracks[0];
            break;
          }
        } catch {}
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(6, limit) }, worker));
  const tracks = resolved.filter(Boolean);
  if (!tracks.length) return null;
  for (const track of tracks) mirrorSources.set(track, service);
  return {
    pluginInfo: { totalTracks: limit },
    loadType: isTrack ? 'track' : 'playlist',
    playlist: isTrack ? null : { name: metadata.name || null },
    tracks,
  };
}

function queryFor(input, library = {}, search = 'ytsearch') {
  let value = input?.trim();
  if (value && value.startsWith('<') && value.endsWith('>') && value.length > 2) {
    value = value.slice(1, -1).trim();
  }
  if (!value || value.length > 300) fail('Enter a song title or provider link (up to 300 characters).');
  const prefixed = /^library:\S/i.test(value);
  const title = prefixed ? value.slice(8).trim() : value;
  const key = Object.hasOwn(library, title) ? title : Object.keys(library).find(k => k.toLowerCase() === title.toLowerCase());
  if (prefixed || key !== undefined) {
    if (key === undefined) fail('Unknown library track. Use /music library.');
    const source = library[key];
    if (typeof source !== 'string' || !/^https?:\/\//i.test(source))
      fail('Configure an HTTP audio source for this library track.');
    return { query: source };
  }
  const spotifyUri = spotifyUriPattern.exec(value);
  if (spotifyUri) {
    return { query: `https://open.spotify.com/${spotifyUri[1].toLowerCase()}/${spotifyUri[2]}` };
  }
  const searchMatch = searchPrefixPattern.exec(value);
  if (searchMatch) {
    const rawPrefix = (searchMatch[1] || searchMatch[3]).toLowerCase();
    const rawRest = searchMatch[1] ? searchMatch[2] : searchMatch[4];
    const isShortUpperTitle = !searchMatch[1] && rawPrefix.length <= 2 && rawRest.trim().length <= 3 && !/^\s/.test(rawRest) && value === value.toUpperCase();
    if (!isShortUpperTitle) {
      const rest = rawRest.trim();
      if (!rest) fail('Enter a song title after the search prefix.');
      return { query: rest, source: searchPrefixes[rawPrefix] };
    }
  }
  if (!/^[a-z][\w+.-]*:\/\//i.test(value) && !/\s/.test(value)) {
    const slashIdx = value.indexOf('/');
    const candidateHost = (slashIdx === -1 ? value : value.slice(0, slashIdx)).toLowerCase();
    if (mediaHosts.has(candidateHost) || candidateHost.endsWith('.bandcamp.com')) {
      value = `https://${value}`;
    }
  }
  if (/^[a-z][\w+.-]*:\/\//i.test(value) || spotifyUriIntentPattern.test(value)) {
    let url;
    try {
      url = new URL(value);
    } catch {
      fail('Invalid music link.');
    }
    if (
      url.protocol !== 'https:' ||
      url.port ||
      url.username ||
      url.password ||
      !(mediaHosts.has(url.hostname) || url.hostname.endsWith('.bandcamp.com'))
    )
      fail('Use an HTTPS link from a supported music provider.');
    if (url.hostname === 'play.spotify.com') url.hostname = 'open.spotify.com';
    if (url.hostname === 'embed.music.apple.com' || url.hostname === 'geo.music.apple.com') url.hostname = 'music.apple.com';
    if (url.hostname === 'www.youtube-nocookie.com') url.hostname = 'www.youtube.com';
    return { query: url.href };
  }
  if (!searchSources.has(search))
    fail('Configure a supported music search source.');
  return { query: value, source: search };
}
async function resolveSpotifyShortLink(urlString, fetchImpl = fetch) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname !== 'spotify.link') return null;
  try {
    const res = await fetchImpl(url.href, {
      redirect: 'follow',
      signal: AbortSignal.timeout(8000),
      headers: { Accept: 'text/html', 'User-Agent': 'Mozilla/5.0' },
    });
    if (!res.url) return null;
    const finalUrl = new URL(res.url);
    if (finalUrl.protocol !== 'https:' || !['open.spotify.com', 'play.spotify.com'].includes(finalUrl.hostname)) {
      return null;
    }
    if (finalUrl.hostname === 'play.spotify.com') finalUrl.hostname = 'open.spotify.com';
    return finalUrl.href;
  } catch {
    return null;
  }
}

async function resolveAudio(searchFn, query, requester, action, fetchImpl) {
  let effectiveQuery = query;
  if (!query.source && /^https:\/\/spotify\.link\//i.test(query.query)) {
    const expanded = await resolveSpotifyShortLink(query.query, fetchImpl);
    if (expanded) effectiveQuery = { query: expanded };
  }
  const spotifyTarget = !effectiveQuery.source ? parseSpotifyTarget(effectiveQuery.query) : null;
  const appleTarget = !effectiveQuery.source && !spotifyTarget ? parseAppleMusicTarget(effectiveQuery.query) : null;
  const hasMirrorTarget = Boolean(spotifyTarget || appleTarget);
  let result;
  let caught;
  try {
    result = await searchFn(effectiveQuery, requester);
  } catch (error) {
    if (error?.expose) throw error;
    caught = error;
  }
  if (!caught && result && result.loadType !== 'error' && (!hasMirrorTarget || result.tracks?.length)) {
    return result;
  }
  if (spotifyTarget) {
    try {
      const metadata = await fetchSpotifyMetadata(spotifyTarget, fetchImpl);
      const fallback = await resolveMetadataFallback(searchFn, metadata, spotifyTarget.type === 'track', requester, 'Spotify');
      if (fallback) return fallback;
    } catch {}
  }
  if (appleTarget) {
    try {
      const metadata = await fetchAppleMusicMetadata(appleTarget, fetchImpl);
      const fallback = await resolveMetadataFallback(searchFn, metadata, appleTarget.type === 'song', requester, 'Apple Music');
      if (fallback) return fallback;
    } catch {}
  }
  if (query.source === 'spsearch') {
    fail('Paste a public Spotify link or try `yt:artist title`. Spotify title search requires SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET on the audio server.');
  }
  if (query.source === 'amsearch') {
    fail('Paste a public Apple Music link or try `yt:artist title`. Apple Music search requires LavaSrc Apple Music support on the audio server.');
  }
  if (hasMirrorTarget || /^https:\/\/spotify\.link\//i.test(query.query)) {
    fail('This link did not load. Copy the full public track, album or playlist link, or try `yt:artist title`.');
  }
  if (caught && /has not '([^']+)' enabled/i.test(caught?.message || '')) {
    fail('That music source is not enabled on the audio server. Configure the Lavalink plugin and try again.');
  }
  fail(
    action === 'search'
      ? 'The music provider could not resolve this search. Try a library track or another provider.'
      : 'The music provider could not load this track. Try a library track or another provider.',
  );
}
const locks = new Set();
const pinLocks = new Set();
const votes = new WeakMap();
function joinBudget(lines, limit = 1950) {
  const out = [];
  let len = 0;
  for (const line of lines) {
    const add = (out.length ? 1 : 0) + line.length;
    if (len + add > limit) break;
    out.push(line);
    len += add;
  }
  return out.join('\n');
}
function isLocked(guildId) {
  return locks.has(guildId);
}
function safeMarkdown(text, max = 130) {
  const flat = String(text || '').replace(/\s+/g, ' ').trim().slice(0, max);
  return escapeMarkdown(flat, { maskedLink: true, heading: true, bulletedList: true, numberedList: true }).replace(/\]\(/g, ']\\(');
}
function libraryTitles(library) {
  return new Map(Object.entries(library || {}).map(([name, uri]) => [uri, name]));
}

function trackName(track, titles, limit = 130) {
  // HTTP audio sources can report their private URL as the track title.
  const { title, uri } = track?.info || {};
  return safeMarkdown(titles.get(uri) || titles.get(title) || title || 'Unknown track', limit);
}

function missingTracks(result) {
  const total = result.pluginInfo?.totalTracks;
  return result.loadType === 'playlist' && Number.isSafeInteger(total) ? Math.max(0, total - result.tracks.length) : 0;
}

function missingHint(count) {
  return count ? `\n${count} ${count === 1 ? 'track was' : 'tracks were'} unavailable. Try the missing titles with \`/music search\`.` : '';
}

function noMatches(query) {
  if (query.source === 'spsearch') return 'No Spotify matches. Try a public Spotify link or `yt:artist title`. Title search needs Spotify credentials on the audio server.';
  if (query.source === 'amsearch') return 'No Apple Music matches. Try a public Apple Music link or `yt:artist title`.';
  return 'No tracks found. Try the artist and title together, or paste a public track link.';
}

const READ_ONLY_ACTIONS = new Set(['library', 'liked', 'history', 'now', 'queue', 'search']);
const VOICE_TYPES = new Set([ChannelType.GuildVoice, ChannelType.GuildStageVoice]);

async function act(i, c, action, args) {
  const guild = i.guild;
  const sender = i.member;
  const library = c.config.integrations?.musicLibrary || {};
  const titles = libraryTitles(library);
  if (action === 'library')
    return (
      Object.keys(library)
        .slice(0, 50)
        .map((k) => 'library:' + safeMarkdown(k, 300))
        .join('\n')
        .slice(0, 1850) || 'No server library tracks configured.'
    );
  const likes = () =>
    c.db
      .prepare('SELECT title FROM music_likes WHERE guild=? AND user=? ORDER BY rowid DESC LIMIT 10')
      .all(guild.id, sender.id);
  if (action === 'liked' || action === 'history') {
    const rows =
      action === 'liked'
        ? likes()
        : c.db
            .prepare('SELECT title FROM music_history WHERE guild=? ORDER BY id DESC LIMIT 10')
            .all(guild.id);
    const lines = rows.map((r, n) => `${n + 1}. ${safeMarkdown(titles.get(r.title) || r.title, 130)}`);
    return joinBudget(lines, 1950) || 'No tracks saved yet.';
  }
  if (isQuizActive(guild.id)) {
    fail('A Music Quiz is currently running in this server. Finish or stop it before using music controls.');
  }
  if (
    action === 'search' &&
    args.query?.trim() &&
    !args.source &&
    !searchPrefixPattern.test(args.query.trim()) &&
    !spotifyUriPattern.test(args.query.trim()) &&
    !/^https?:/i.test(args.query.trim())
  ) {
    const query = args.query.trim().toLowerCase().replace(/^library:/, '');
    const matches = Object.keys(library).filter(name => name.toLowerCase().includes(query)).slice(0, 5);
    if (matches.length) return matches.map(name => 'library:' + safeMarkdown(name, 300)).join('\n').slice(0, 1900);
  }
  const manager = c.musicManager || managers.get(c.client);
  if (!manager?.nodeManager.leastUsedNodes().length)
    fail('The audio server is offline. Configure Lavalink to enable playback.');
  let p = manager.getPlayer(guild.id);
  const searchSource = args.source || c.config.integrations?.musicSearch;

  if (action === 'search') {
    const requester = { id: sender?.id || i.user?.id || '0', username: sender?.user?.username || i.user?.username || 'Member' };
    const node = manager.nodeManager.leastUsedNodes()[0];
    const query = queryFor(args.query, library, searchSource);
    const result = await resolveAudio(
      (q, r) => node.search(q, r),
      query,
      requester,
      'search',
      c.fetch,
    );
    const lines = result.tracks.slice(0, 5).map((t, n) => `${n + 1}. ${trackName(t, titles)}`);
    if (!lines.length) return noMatches(query);
    const header =
      result.loadType === 'playlist' && result.playlist?.name
        ? [`Playlist · **${safeMarkdown(result.playlist.name, 100)}** (${result.tracks.length} tracks)`]
        : [];
    return [...header, ...lines].join('\n').slice(0, 1800) + missingHint(missingTracks(result));
  }

  if (action === 'now' || action === 'queue') {
    if (!p) fail('There is no player in this server.');
    const queue = p.queue,
      t = queue.current;
    if (action === 'now')
      return t
        ? `${trackName(t, titles)} · ${Math.floor(p.position / 1000)}s · volume ${p.volume}%`
        : 'Nothing is playing.';
    const page = args.number ?? 1;
    if (!Number.isInteger(page) || page < 1) fail('Enter a positive page number.');
    const lines = queue.tracks
      .slice((page - 1) * 10, page * 10)
      .map((v, n) => `${(page - 1) * 10 + n + 1}. ${trackName(v, titles)}`);
    return [
      `Playing · ${t ? trackName(t, titles) : 'Nothing'}`,
      ...lines,
      `${queue.tracks.length} queued · repeat ${p.repeatMode}`,
    ].join('\n');
  }

  const voice = sender.voice?.channel;
  if (!VOICE_TYPES.has(voice?.type)) fail('Join a voice channel first.');
  if (p?.voiceChannelId && p.voiceChannelId !== voice.id)
    fail('Join the voice channel where Zetacord is playing.');
  if (!voice.permissionsFor(guild.members.me)?.has([P.Connect, P.Speak]))
    fail('Zetacord needs Connect and Speak in that channel.');
  const requester = { id: sender.id, username: sender.user.username };
  if (!p && !['play', 'playtop', 'join'].includes(action))
    fail('There is no player in this server.');

  if (action === 'play' || action === 'playtop') {
    const parsedQuery = queryFor(args.query, library, searchSource);
    const created = !p;
    if (!p)
      p = manager.createPlayer({
        guildId: guild.id,
        voiceChannelId: voice.id,
        textChannelId: i.channel.id,
        selfDeaf: true,
        volume: 60,
      });
    let result;
    try {
      if (!p.connected) await p.connect();
      if (voice.type === ChannelType.GuildStageVoice) {
        await guild.members.me?.voice?.setSuppressed?.(false).catch(() => {});
      }
      result = await resolveAudio(
        (q, r) => p.search(q, r),
        parsedQuery,
        requester,
        'play',
        c.fetch,
      );
      if (!result.tracks.length) {
        if (created) await p.destroy?.('No tracks found').catch(() => {});
        return args.playlistEntry ? { added: 0, missed: 0 } : noMatches(parsedQuery);
      }
    } catch (error) {
      if (created) await p.destroy?.('Track load failed').catch(() => {});
      throw error;
    }
    if (isQuizActive(guild.id)) {
      fail('A Music Quiz started while loading this request.');
    }
    const queue = p.queue;
    const isPlaylist = result.loadType === 'playlist';
    const tracks = isPlaylist ? result.tracks : result.tracks.slice(0, 1);
    const remaining = 500 - queue.tracks.length;
    if (remaining <= 0) fail('The queue holds 500 tracks.');
    const added = tracks.slice(0, remaining);
    await queue.add(added, action === 'playtop' ? 0 : undefined);
    if (!p.playing && !p.paused) await p.play();
    const missed = missingTracks(result);
    if (args.playlistEntry) return { added: added.length, missed, limited: tracks.length - added.length };
    if (!isPlaylist) return `Queued **${trackName(added[0], titles)}**.`;
    const listName = result.playlist?.name ? ` from **${safeMarkdown(result.playlist.name, 100)}**` : '';
    const feedback = added.length < tracks.length
      ? `Queued ${added.length} of ${tracks.length} tracks${listName} (queue limit: 500).`
      : `Queued ${added.length} ${added.length === 1 ? 'track' : 'tracks'}${listName}.`;
    return feedback + missingHint(missed);
  }

  if (!p)
    p = manager.createPlayer({
      guildId: guild.id,
      voiceChannelId: voice.id,
      textChannelId: i.channel.id,
      selfDeaf: true,
      volume: 60,
    });
  if (!p.connected) await p.connect();
  const queue = p.queue,
    t = queue.current;
  if (action === 'join') return `Joined <#${voice.id}>.`;
  if (action === 'volume' && args.number == null) return 'Volume · ' + p.volume + '%';
  if (action === 'like') {
    if (!t?.info.uri) fail('Play a track with a source link first.');
    const params = [guild.id, sender.id, t.info.uri];
    if (c.db.prepare('DELETE FROM music_likes WHERE guild=? AND user=? AND uri=?').run(...params).changes)
      return 'Removed from liked tracks.';
    c.db.prepare('INSERT INTO music_likes VALUES(?,?,?,?)').run(...params, String(t.info.title || 'Unknown track').slice(0, 130));
    return 'Added to liked tracks.';
  }
  const listeners = voice.members.filter((m) => !m.user.bot);
  const dj =
    sender.permissions.has(P.ManageGuild) || sender.roles.cache.has(c.config.role.dj) || listeners.size === 1;
  if (action === 'skip' && !dj && t?.requester?.id !== sender.id) {
    const voters = votes.get(p) || new Set();
    voters.add(sender.id);
    votes.set(p, voters);
    const count = [...voters].filter((id) => listeners.has(id)).length;
    const needed = Math.floor(listeners.size / 2) + 1;
    if (count < needed) return `Skip votes · ${count}/${needed}`;
  } else if (!dj && !(action === 'skip' && t?.requester?.id === sender.id))
    fail('This control requires the DJ role or Manage Server while others are listening.');
  const n = args.number;
  switch (action) {
    case 'pause':
      if (!t) fail('Nothing is playing.');
      if (p.paused) return 'Already paused.';
      await p.pause();
      return 'Paused.';
    case 'resume':
      if (!t) fail('Nothing is playing.');
      if (!p.paused) return 'Not paused.';
      await p.resume();
      return 'Resumed.';
    case 'leave':
      await p.destroy('Requested disconnect');
      return 'Disconnected.';
    case 'skip':
      if (!t) fail('Nothing is playing.');
      if (!queue.tracks.length) {
        if (typeof p.stopPlaying === 'function') await p.stopPlaying(false, false);
        else await p.skip(0, false);
        return 'Skipped. The queue is empty.';
      }
      await p.skip();
      return 'Skipped.';
    case 'shuffle':
      await queue.shuffle();
      return 'Queue shuffled.';
    case 'clear':
      await queue.splice(0, queue.tracks.length);
      return 'Queue cleared.';
    case 'volume':
      if (!Number.isInteger(n) || n < 0 || n > 100) fail('Choose a volume from 0 to 100.');
      await p.setVolume(n);
      return `Volume · ${n}%`;
    case 'seek':
      if (!t?.info.isSeekable || !Number.isInteger(n) || n < 0 || n * 1000 >= t.info.duration)
        fail('Choose a time within a seekable track.');
      await p.seek(n * 1000);
      return `Position · ${n}s`;
    case 'loop':
      if (!['track', 'queue', 'off'].includes(args.mode)) fail('Choose track, queue or off.');
      await p.setRepeatMode(args.mode);
      return `Repeat · ${args.mode}`;
    case 'filter':
      if (!['off', 'bass', 'nightcore'].includes(args.mode)) fail('Choose off, bass or nightcore.');
      await p.filterManager.resetFilters();
      if (args.mode === 'bass') await p.filterManager.setEQPreset('BassboostMedium');
      if (args.mode === 'nightcore') await p.filterManager.toggleNightcore();
      return `Filter · ${args.mode}`;
    case 'remove':
    case 'skipto':
    case 'move':
      if (!Number.isInteger(n) || n < 1 || n > queue.tracks.length)
        fail('Choose an existing queue position.');
      if (action === 'skipto') {
        await p.skip(n);
        return `Skipped to track ${n}.`;
      }
      if (action === 'remove') {
        await queue.splice(n - 1, 1);
        return 'Track removed.';
      }
      if (!Number.isInteger(args.to) || args.to < 1 || args.to > queue.tracks.length)
        fail('Choose an existing destination position.');
      const tracks = [...queue.tracks];
      tracks.splice(args.to - 1, 0, tracks.splice(n - 1, 1)[0]);
      await queue.splice(0, queue.tracks.length, tracks);
      return 'Track moved.';
    default:
      fail('Unknown music control.');
  }
}
async function operate(i, c, action, args) {
  if (READ_ONLY_ACTIONS.has(action) || action === 'like') {
    return act(i, c, action, args);
  }
  const id = i.guild.id;
  if (locks.has(id)) fail('Another music request is in progress. Try again in a moment.');
  locks.add(id);
  try {
    return await act(i, c, action, args);
  } finally {
    locks.delete(id);
  }
}
async function playlist(i, c, action) {
  const g = i.guild.id,
    u = i.user.id,
    db = c.db;
  if (action === 'list') {
    const lists = db
      .prepare(
        'SELECT name,COUNT(*) AS n FROM music_playlists WHERE guild=? AND user=? GROUP BY name ORDER BY name',
      )
      .all(g, u);
    return lists.map((row) => safeMarkdown(row.name, 40) + ' · ' + row.n + (row.n === 1 ? ' track' : ' tracks')).join('\n') || 'No playlists.';
  }
  const name = i.options.getString('list', true).trim().toLowerCase();
  if (!name) fail('Enter a playlist name.');
  const rows = db
    .prepare('SELECT id,query FROM music_playlists WHERE guild=? AND user=? AND name=? ORDER BY id')
    .all(g, u, name);
  if (action === 'add') {
    const value = i.options.getString('query', true).trim();
    queryFor(value, c.config.integrations?.musicLibrary, c.config.integrations?.musicSearch);
    const lists = db
      .prepare('SELECT COUNT(DISTINCT name) AS n FROM music_playlists WHERE guild=? AND user=?')
      .get(g, u);
    if (!rows.length && lists.n >= 20) fail('You can save 20 playlists.');
    if (rows.length >= 20) fail('A playlist holds 20 tracks.');
    db.prepare('INSERT INTO music_playlists(guild,user,name,query) VALUES(?,?,?,?)').run(g, u, name, value);
    return 'Track saved to ' + safeMarkdown(name, 40) + '.';
  }
  if (!rows.length) fail('Playlist not found.');
  if (action === 'delete') {
    db.prepare('DELETE FROM music_playlists WHERE guild=? AND user=? AND name=?').run(g, u, name);
    return 'Playlist deleted.';
  }
  if (action === 'remove') {
    const row = rows[i.options.getInteger('position', true) - 1];
    if (!row) fail('Choose an existing track number.');
    db.prepare('DELETE FROM music_playlists WHERE id=? AND guild=? AND user=?').run(row.id, g, u);
    return 'Track removed.';
  }
  if (action === 'show') return rows.map((r, n) => n + 1 + '. ' + safeMarkdown(r.query, 84).slice(0, 92)).join('\n');
  if (locks.has(g)) fail('Another music request is in progress.');
  locks.add(g);
  let completed = 0;
  let lastError = null;
  let missed = 0;
  let limited = 0;
  const skipped = [];
  try {
    for (const [index, row] of rows.entries()) {
      try {
        const entry = await act(i, c, 'play', { query: row.query, playlistEntry: true });
        if (entry.added) completed++;
        else skipped.push(index + 1);
        missed += entry.missed;
        limited += entry.limited || 0;
      } catch (error) {
        skipped.push(index + 1);
        lastError = error;
        const msg = error?.message || '';
        if (
          /500 tracks|offline|Join a voice|Connect and Speak|Music Quiz|currently playing/i.test(msg)
        ) {
          if (!completed) throw error;
          for (let n = index + 2; n <= rows.length; n++) skipped.push(n);
          break;
        }
      }
    }
    if (!completed && lastError) throw lastError;
  } finally {
    locks.delete(g);
  }
  const summary = [`Queued ${completed} of ${rows.length} playlist entries.` + missingHint(missed)];
  if (limited) summary.push(`The 500-track queue limit left out ${limited} more.`);
  if (skipped.length) {
    summary.push(`Skipped positions ${skipped.join(', ')}. Check them with \`/music playlist show\`.`);
    if (lastError?.expose) summary.push(lastError.message);
    else summary.push('Try those entries separately with `/music play`.');
  }
  return summary.join('\n');
}
async function lyrics(i, c, key) {
  const notes = c.config.integrations?.musicLyrics || {};
  const noteFor = name => Object.hasOwn(notes, name) && typeof notes[name] === 'string' && notes[name].trim();
  if (key) {
    const supplied = noteFor(key);
    if (!supplied) fail('No lyrics are available for that library track.');
    return supplied.slice(0, 50000);
  }
  const manager = c.musicManager || managers.get(c.client);
  const player = manager?.getPlayer(i.guild.id);
  if (!i.member.voice?.channelId || i.member.voice.channelId !== player?.voiceChannelId)
    fail('Join the voice channel where Zetacord is playing to read the current lyrics.');
  const track = player.queue.current;
  if (!track) fail('Nothing is playing.');
  const library = c.config.integrations?.musicLibrary || {};
  const entry = Object.keys(library).find(name => library[name] === track.info?.uri);
  const supplied = entry && noteFor(entry);
  if (supplied) return supplied.slice(0, 50000);

  let result;
  try {
    result = await player.getCurrentLyrics();
  } catch {
    fail('The audio node could not retrieve lyrics. Check its lyrics plugin and provider.');
  }
  if (i.member.voice?.channelId !== player.voiceChannelId || manager.getPlayer(i.guild.id) !== player)
    fail('Join the voice channel where Zetacord is playing to read the current lyrics.');
  if (player.queue.current !== track) fail('The song changed during lookup. Try again.');
  if (typeof result?.text === 'string' && result.text.trim()) return result.text.slice(0, 50000);
  const lines = Array.isArray(result?.lines) ? result.lines : [];
  const text = lines.slice(0, 1500).map(row => typeof row?.line === 'string' ? row.line.slice(0, 1000) : '').join('\n').trim();
  if (!text) fail('No lyrics are available for the current song.');
  return text.slice(0, 50000);
}
function getManager(c) {
  return c.musicManager || managers.get(c.client) || null;
}

function formatDuration(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const mm = hours ? String(minutes).padStart(2, '0') : String(minutes);
  return `${hours ? hours + ':' : ''}${mm}:${String(seconds).padStart(2, '0')}`;
}

function trackDuration(track) {
  const info = track?.info;
  return !info?.isStream && Number.isFinite(info?.duration) && info.duration > 0 ? info.duration : 0;
}

function progressBar(position, track) {
  const duration = trackDuration(track);
  const elapsed = Math.max(0, Math.min(duration || Infinity, Number(position) || 0));
  if (!duration) return `${track.info?.isStream ? 'LIVE' : 'Elapsed'} · ${formatDuration(elapsed)}`;
  const idx = Math.round((elapsed / duration) * 13);
  return `${formatDuration(elapsed)} ${'━'.repeat(idx)}●${'─'.repeat(13 - idx)} ${formatDuration(duration)}`;
}

const serviceLabels = new Map([
  ['youtube', 'YouTube'], ['youtubemusic', 'YouTube Music'], ['spotify', 'Spotify'],
  ['applemusic', 'Apple Music'], ['soundcloud', 'SoundCloud'], ['bandcamp', 'Bandcamp'],
  ['vimeo', 'Vimeo'], ['twitch', 'Twitch'], ['library', 'Library'],
]);

function sourceBadge(track, library) {
  const { uri, sourceName } = track?.info || {};
  if (library.has(uri)) return 'Library';
  if (mirrorSources.has(track)) return `${mirrorSources.get(track)} · YouTube match`;
  const service = serviceLabels.get(String(sourceName || '').toLowerCase().replace(/\s/g, ''));
  if (service) return service;
  const host = URL.parse(uri)?.hostname;
  if (host === 'music.youtube.com') return 'YouTube Music';
  if (host === 'youtu.be' || host === 'www.youtube-nocookie.com') return 'YouTube';
  if (host === 'spotify.link') return 'Spotify';
  if (host === 'soundcloud.app.goo.gl') return 'SoundCloud';
  if (host === 'music.apple.com' || host?.endsWith('.music.apple.com')) return 'Apple Music';
  if (host === 'twitch.tv' || host?.endsWith('.twitch.tv')) return 'Twitch';
  for (const service of ['youtube', 'spotify', 'soundcloud', 'bandcamp', 'vimeo']) {
    if (host === service + '.com' || host?.endsWith('.' + service + '.com')) return serviceLabels.get(service);
  }
  return 'Audio';
}

function queueTiming(player, current, queued, repeat) {
  const known = queued.reduce((sum, track) => sum + trackDuration(track), 0);
  const unbounded = queued.some((track) => !trackDuration(track));
  const duration = trackDuration(current);
  const summary = [`${queued.length} queued`];
  if (queued.length) summary.push(unbounded ? (known ? `${formatDuration(known)}+` : 'Length unknown') : formatDuration(known));
  if (current && repeat === 'track') summary.push('Current track repeats');
  else if (repeat === 'queue' && (current || queued.length)) summary.push('Queue repeats');
  else if (current && duration && !unbounded) {
    const scale = player.filterManager?.data?.timescale;
    const speed = (scale?.speed || 1) * (scale?.rate || 1);
    const remaining = (known + Math.max(0, duration - (player.position || 0))) / speed;
    if (player.paused) summary.push(`${formatDuration(remaining)} left`);
    else summary.push(`Ends <t:${Math.ceil((Date.now() + remaining) / 1000)}:R>`);
  }
  return summary.join(' · ');
}

function renderController(player, config, view = 'now', page = 1, notice = null, isPublic = false) {
  const current = player?.queue?.current || null;
  const queued = player?.queue?.tracks || [];
  const repeat = player?.repeatMode || 'off';
  const paused = Boolean(player?.paused);
  const volume = player?.volume ?? 60;
  const library = libraryTitles(config?.integrations?.musicLibrary);
  const effects = [];
  if (player?.filterManager?.filters?.nightcore) effects.push('Nightcore');
  if (player?.filterManager?.equalizerBands?.some((band) => band?.gain)) effects.push('Bass');
  const filter = effects.join(' + ') || 'Off';
  const status = paused ? 'Paused' : 'Now playing';
  const timing = queueTiming(player, current, queued, repeat);
  const embed = new EmbedBuilder().setColor(config?.client?.color || '#5865F2');
  const pages = Math.max(1, Math.ceil(queued.length / 10));
  const safePage = Math.max(1, Math.min(pages, Number.isInteger(page) ? page : 1));
  const empty = 'Add a song or playlist with `/music play`.';
  const currentLines = current ? [
    `\`${sourceBadge(current, library)}\`  **${trackName(current, library)}**`,
    current.info?.author && !library.has(current.info.uri) ? safeMarkdown(current.info.author, 80) : null,
    `\`${progressBar(player.position, current)}\``,
  ].filter(Boolean) : ['Nothing is playing.'];
  function queueLine(track, index) {
    const duration = trackDuration(track);
    const time = duration ? formatDuration(duration) : track?.info?.isStream ? 'LIVE' : '—';
    return `\`${String(index + 1).padStart(2, '0')}\`  ${trackName(track, library, 96)}  ·  \`${time}\`  ·  ${sourceBadge(track, library)}`;
  }

  if (view === 'queue') {
    const start = (safePage - 1) * 10;
    const lines = queued.slice(start, start + 10).map((track, idx) => queueLine(track, start + idx));
    const header = [...(current ? [`**${status}**`, ...currentLines] : currentLines), '', timing];
    const items = lines.length ? lines : [empty];
    const shown = joinBudget([...header, ...items], 3900);
    const omitted = header.length + items.length - shown.split('\n').length;
    const desc = omitted > 0 ? `${shown}\n… (+${omitted} more on this page)` : shown;
    embed
      .setTitle(`Music queue · Page ${safePage}/${pages}`)
      .setDescription(desc)
      .setFooter({ text: `Volume ${volume}%   ·   Loop ${repeat}   ·   Filter ${filter}` });
  } else {
    embed
      .setTitle(current ? status : 'Music player')
      .setDescription(joinBudget(currentLines, 1950))
      .addFields(
        { name: 'Volume', value: `${volume}%`, inline: true },
        { name: 'Loop', value: repeat, inline: true },
        { name: 'Filter', value: filter, inline: true },
        {
          name: repeat === 'track' && current ? 'After repeat' : 'Up next',
          value: [queued.length ? joinBudget(queued.slice(0, 3).map(queueLine), 850) : empty, timing].join('\n\n').slice(0, 1024),
        },
      );
  }

  const controls = new ActionRowBuilder().addComponents(
    new ButtonBuilder().setCustomId('zeta:music:toggle').setLabel(paused ? 'Resume' : 'Pause').setStyle(ButtonStyle.Primary).setDisabled(!current),
    new ButtonBuilder().setCustomId('zeta:music:skip').setLabel('Skip').setStyle(ButtonStyle.Secondary).setDisabled(!current),
    new ButtonBuilder().setCustomId('zeta:music:loop').setLabel(`Loop: ${repeat}`).setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('zeta:music:shuffle').setLabel('Shuffle').setStyle(ButtonStyle.Secondary).setDisabled(queued.length < 2),
    new ButtonBuilder().setCustomId('zeta:music:like').setLabel('Like').setStyle(ButtonStyle.Success).setDisabled(!current?.info?.uri),
  );
  const navigation = view === 'queue' ? [
    new ButtonBuilder().setCustomId(`zeta:music:qprev:${Math.max(1, safePage - 1)}`).setLabel('Previous').setStyle(ButtonStyle.Secondary).setDisabled(safePage <= 1),
    new ButtonBuilder().setCustomId(`zeta:music:qnext:${Math.min(pages, safePage + 1)}`).setLabel('Next').setStyle(ButtonStyle.Secondary).setDisabled(safePage >= pages),
    new ButtonBuilder().setCustomId('zeta:music:now').setLabel('Now playing').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`zeta:music:qrefresh:${safePage}`).setLabel('Refresh').setStyle(ButtonStyle.Secondary),
  ] : [
    new ButtonBuilder().setCustomId('zeta:music:queue:1').setLabel(`Queue (${queued.length})`).setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId('zeta:music:now').setLabel('Refresh').setStyle(ButtonStyle.Secondary),
  ];
  if (view !== 'queue' && !isPublic) {
    navigation.push(new ButtonBuilder().setCustomId('zeta:music:pin').setLabel('Post to channel').setStyle(ButtonStyle.Secondary));
  }
  navigation.push(new ButtonBuilder().setCustomId('zeta:music:leave').setLabel('Stop').setStyle(ButtonStyle.Danger));
  return {
    content: notice ?? '',
    embeds: [embed],
    components: [controls, new ActionRowBuilder().addComponents(...navigation)],
    allowedMentions: { parse: [] },
  };
}

async function component(i, c) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:music:')) return false;
  if (!i.isButton?.()) return false;
  if (isQuizActive(i.guild.id)) {
    fail('A Music Quiz is currently running in this server.');
  }
  const parts = i.customId.split(':');
  const action = parts[2];
  const arg = parts[3];
  const manager = getManager(c);
  const player = manager?.getPlayer(i.guild.id);
  const isPublic = !((i.message?.flags?.bitfield ?? 0) & MessageFlags.Ephemeral);

  if (action === 'pin') {
    if (!player) fail('There is no active player in this server.');
    const voice = i.member?.voice?.channel;
    if (!voice || voice.id !== player.voiceChannelId) fail('Join the voice channel where Zetacord is playing.');
    const canSend =
      i.channel?.isSendable?.() &&
      i.channel.permissionsFor?.(i.member)?.has([P.ViewChannel, P.SendMessages]) &&
      i.channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks]);
    if (!canSend) fail('You and Zetacord need permission to post embeds in this channel.');
    if (pinLocks.has(i.guild.id)) fail('Another controller post is already in progress. Try again in a moment.');
    pinLocks.add(i.guild.id);
    let updatedExisting = false;
    try {
      const payload = renderController(player, c.config, 'now', 1, null, true);
      const prev = pinnedControllers.get(i.guild.id);
      if (prev && prev.channelId === i.channel.id && i.channel.messages?.fetch) {
        try {
          const msg = await i.channel.messages.fetch(prev.messageId);
          await msg.edit(payload);
          updatedExisting = true;
        } catch {}
      } else if (prev && prev.channelId !== i.channel.id) {
        try {
          const oldCh = i.guild.channels?.cache?.get(prev.channelId);
          if (oldCh?.messages?.fetch) {
            const oldMsg = await oldCh.messages.fetch(prev.messageId);
            await oldMsg.delete?.();
          }
        } catch {}
      }
      if (!updatedExisting) {
        const sent = await i.channel.send(payload);
        if (sent?.id) pinnedControllers.set(i.guild.id, { channelId: i.channel.id, messageId: sent.id });
      }
    } finally {
      pinLocks.delete(i.guild.id);
    }
    await i.reply({
      content: updatedExisting ? 'Updated the live music controller in this channel.' : 'Posted the live music controller in this channel.',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (action === 'like') {
    const msg = await operate(i, c, 'like', {});
    await i.reply({ content: msg, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    return true;
  }

  if (action === 'now' || action === 'queue' || action === 'qprev' || action === 'qnext' || action === 'qrefresh') {
    const view = action === 'now' ? 'now' : 'queue';
    const page = view === 'queue' ? Math.max(1, Number(arg) || 1) : 1;
    await operate(i, c, view, { number: page });
    const latest = manager?.getPlayer(i.guild.id);
    if (!latest) fail('There is no active player in this server.');
    await i.update(renderController(latest, c.config, view, page, null, isPublic));
    return true;
  }

  const repeatOrder = ['off', 'track', 'queue'];
  let note;
  if (action === 'toggle') {
    note = await operate(i, c, player?.paused ? 'resume' : 'pause', {});
  } else if (action === 'skip') {
    note = await operate(i, c, 'skip', {});
  } else if (action === 'loop') {
    const next = repeatOrder[(repeatOrder.indexOf(player?.repeatMode || 'off') + 1) % repeatOrder.length];
    note = await operate(i, c, 'loop', { mode: next });
  } else if (action === 'shuffle') {
    note = await operate(i, c, 'shuffle', {});
  } else if (action === 'leave') {
    note = await operate(i, c, 'leave', {});
    await i.update({ content: note, embeds: [], components: [], allowedMentions: { parse: [] } });
    return true;
  } else {
    return false;
  }

  const latest = manager?.getPlayer(i.guild.id);
  if (!latest) {
    await i.update({ content: note || 'Playback ended.', embeds: [], components: [], allowedMentions: { parse: [] } });
    return true;
  }
  const title = i.message?.embeds?.[0]?.title || '';
  const showingQueue = /^Music queue/i.test(title);
  const currentPage = Number(/Page (\d+)\//i.exec(title)?.[1]) || 1;
  await i.update(renderController(latest, c.config, showingQueue ? 'queue' : 'now', showingQueue ? currentPage : 1, note, isPublic));
  return true;
}

const command = {
  data,
  async execute(i, c) {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    if (i.options.getSubcommandGroup(false) === 'playlist') {
      return i.editReply({
        content: await playlist(i, c, i.options.getSubcommand()),
        allowedMentions: { parse: [] },
      });
    }
    const sub = i.options.getSubcommand();
    if (sub === 'lyrics') {
      const text = await lyrics(i, c, i.options.getString('track'));
      return i.editReply({ files: [{ attachment: Buffer.from(text), name: 'lyrics.txt' }] });
    }
    const page = i.options.getInteger('number');
    const result = await operate(i, c, sub, {
      query: i.options.getString('query'),
      source: i.options.getString('source'),
      number: page,
      to: i.options.getInteger('to'),
      mode: i.options.getString('mode'),
    });
    const player = getManager(c)?.getPlayer(i.guild.id);
    if ((sub === 'now' || sub === 'queue') && player) {
      return i.editReply(renderController(player, c.config, sub, page ?? 1, null, false));
    }
    await i.editReply({ content: result, allowedMentions: { parse: [] } });
  },
};
const aliases = {
  p: 'play',
  np: 'now',
  q: 'queue',
  dc: 'leave',
  disconnect: 'leave',
  stop: 'leave',
  loopqueue: 'loop',
  replay: 'seek',
  pt: 'playtop',
};
const standalone = new Set([
  'lyrics',
  'play',
  'playtop',
  'join',
  'leave',
  'now',
  'queue',
  'pause',
  'resume',
  'skip',
  'skipto',
  'volume',
  'seek',
  'shuffle',
  'loop',
  ...Object.keys(aliases),
]);
async function message(m, c) {
  const prefix = c.config.client.prefix;
  if (!prefix || !m.content?.startsWith(prefix)) return false;
  const words = m.content.slice(prefix.length).trim().split(/\s+/);
  let action = words.shift().toLowerCase();
  if (action === 'music') action = (words.shift() || 'now').toLowerCase();
  else if (!standalone.has(action)) return false;
  if (action === 'lyrics') {
    let content;
    try {
      const text = await lyrics(m, c, words.join(' ') || null);
      try {
        await m.author.send({ files: [{ attachment: Buffer.from(text), name: 'lyrics.txt' }] });
        content = 'Sent the lyrics by DM.';
      } catch {
        content = 'I couldn’t deliver the DM. Use /music lyrics for a private reply.';
      }
    } catch (error) {
      if (!error.expose) throw error;
      content = error.message;
    }
    await m.channel.send({ content, allowedMentions: { parse: [] } });
    return true;
  }
  if (action === 'loopqueue') words.splice(0, words.length, 'queue');
  if (action === 'replay') words.splice(0, words.length, '0');
  action = Object.hasOwn(aliases, action) ? aliases[action] : action;
  if (!Object.hasOwn(labels, action)) return false;
  let content;
  try {
    content = await operate(m, c, action, {
      query: words.join(' '),
      number: words[0] === undefined ? undefined : Number(words[0]),
      to: Number(words[1]),
      mode: words[0],
    });
  } catch (e) {
    content = e.expose ? e.message : 'Music request failed. Check the audio server and provider.';
    await m.channel.send({ content, allowedMentions: { parse: [] } });
    return true;
  }
  const player = getManager(c)?.getPlayer(m.guild?.id);
  if ((action === 'now' || action === 'queue') && player) {
    await m.channel.send(renderController(player, c.config, action, Number(words[0]) || 1, null, true));
    return true;
  }
  await m.channel.send({ content, allowedMentions: { parse: [] } });
  return true;
}
module.exports = {
  init,
  ready,
  message,
  textCommand: message,
  component,
  commands: [command],
  queryFor,
  resolveAudio,
  getManager,
  setQuizCheck,
  isLocked,
  safeMarkdown,
  renderController,
  parseSpotifyTarget,
  parseSpotifyEmbed,
  parseAppleMusicTarget,
  parseAppleMusicPage,
  operate,
  playlist,
  standalone,
  aliases,
};

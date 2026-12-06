const { LavalinkManager } = require('lavalink-client');
const { SlashCommandBuilder, PermissionFlagsBits: P, MessageFlags, ChannelType } = require('discord.js');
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
    if (['play', 'playtop', 'search'].includes(name))
      s.addStringOption((o) =>
        o
          .setName('query')
          .setDescription('Song title or supported provider link')
          .setRequired(true)
          .setMaxLength(300),
      );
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
const managers = new WeakMap();
async function ready(client, c) {
  if (!process.env.LAVALINK_URL || !process.env.LAVALINK_PASSWORD) return;
  const url = new URL(process.env.LAVALINK_URL);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password)
    throw new Error('Invalid Lavalink endpoint');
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
      onEmptyQueue: { destroyAfterMs: 120000 },
      onDisconnect: { autoReconnect: false, destroyPlayer: true },
    },
  });
  manager.nodeManager.on('error', () => console.error('Audio server connection failed.'));
  manager.on('trackStart', (p, t) => {
    votes.delete(p);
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
  'youtu.be',
  'soundcloud.com',
  'www.soundcloud.com',
  'open.spotify.com',
  'bandcamp.com',
  'vimeo.com',
  'www.twitch.tv',
]);
function queryFor(input, library = {}, search = 'scsearch') {
  const value = input?.trim();
  if (!value || value.length > 300) fail('Enter a song title or provider link (up to 300 characters).');
  const prefixed = value.startsWith('library:');
  const title = prefixed ? value.slice(8).trim() : value;
  const key = Object.hasOwn(library, title) ? title : Object.keys(library).find(k => k.toLowerCase() === title.toLowerCase());
  if (prefixed || key !== undefined) {
    if (key === undefined) fail('Unknown library track. Use /music library.');
    const source = library[key];
    if (typeof source !== 'string' || !/^https?:\/\//i.test(source))
      fail('Configure an HTTP audio source for this library track.');
    return { query: source };
  }
  if (/^[a-z][\w+.-]*:/i.test(value)) {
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
    return { query: url.href };
  }
  if (!['scsearch', 'ytsearch', 'ytmsearch', 'spsearch'].includes(search))
    fail('Configure a supported music search source.');
  return { query: value, source: search };
}
const locks = new Set();
const votes = new WeakMap();
function trackName(t) {
  return String(t?.info?.title || 'Unknown track').slice(0, 130);
}
async function act(i, c, action, args) {
  const guild = i.guild;
  const sender = i.member;
  const library = c.config.integrations?.musicLibrary || {};
  if (action === 'library')
    return (
      Object.keys(library)
        .slice(0, 50)
        .map((k) => 'library:' + k)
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
    return rows.map((r, n) => `${n + 1}. ${r.title.slice(0, 130)}`).join('\n') || 'No tracks saved yet.';
  }
  if (action === 'search' && args.query?.trim()) {
    const query = args.query.trim().toLowerCase().replace(/^library:/, '');
    const matches = Object.keys(library).filter(name => name.toLowerCase().includes(query)).slice(0, 5);
    if (matches.length) return matches.map(name => 'library:' + name).join('\n').slice(0, 1900);
  }
  const manager = c.musicManager || managers.get(c.client);
  if (!manager?.nodeManager.leastUsedNodes().length)
    fail('The audio server is offline. Configure Lavalink to enable playback.');
  const voice = sender.voice?.channel;
  if (voice?.type !== ChannelType.GuildVoice) fail('Join a voice channel first.');
  let p = manager.getPlayer(guild.id);
  if (p?.voiceChannelId && p.voiceChannelId !== voice.id)
    fail('Join the voice channel where Zetacord is playing.');
  if (!voice.permissionsFor(guild.members.me)?.has([P.Connect, P.Speak]))
    fail('Zetacord needs Connect and Speak in that channel.');
  const requester = { id: sender.id, username: sender.user.username };
  if (!p && !['play', 'playtop', 'search', 'join'].includes(action))
    fail('There is no player in this server.');
  // Searches do not join voice or allocate an idle player.
  if (action === 'search') {
    const result = await manager.nodeManager
      .leastUsedNodes()[0]
      .search(queryFor(args.query, library, c.config.integrations?.musicSearch), requester);
    if (result.loadType === 'error')
      fail('The music provider could not resolve this search. Try a library track or another provider.');
    return (
      result.tracks
        .slice(0, 5)
        .map((t, n) => `${n + 1}. ${trackName(t)}`)
        .join('\n')
        .slice(0, 1900) || 'No tracks found.'
    );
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
  if (action === 'play' || action === 'playtop') {
    const result = await p.search(
      queryFor(args.query, library, c.config.integrations?.musicSearch),
      requester,
    );
    if (result.loadType === 'error')
      fail('The music provider could not load this track. Try a library track or another provider.');
    if (!result.tracks.length) return 'No tracks found.';
    const tracks = result.loadType === 'playlist' ? result.tracks : result.tracks.slice(0, 1);
    if (queue.tracks.length + tracks.length > 500) fail('The queue holds 500 tracks.');
    await queue.add(tracks, action === 'playtop' ? 0 : undefined);
    if (!p.playing && !p.paused) await p.play();
    return tracks.length === 1 ? `Queued **${trackName(tracks[0])}**.` : `Queued ${tracks.length} tracks.`;
  }
  if (action === 'now')
    return t
      ? `${trackName(t)} · ${Math.floor(p.position / 1000)}s · volume ${p.volume}%`
      : 'Nothing is playing.';
  if (action === 'volume' && args.number == null) return 'Volume · ' + p.volume + '%';
  if (action === 'queue') {
    const page = args.number ?? 1;
    if (!Number.isInteger(page) || page < 1) fail('Enter a positive page number.');
    const lines = queue.tracks
      .slice((page - 1) * 10, page * 10)
      .map((v, n) => `${(page - 1) * 10 + n + 1}. ${trackName(v)}`);
    return [
      `Playing · ${t ? trackName(t) : 'Nothing'}`,
      ...lines,
      `${queue.tracks.length} queued · repeat ${p.repeatMode}`,
    ].join('\n');
  }
  if (action === 'like') {
    if (!t?.info.uri) fail('Play a track with a source link first.');
    const params = [guild.id, sender.id, t.info.uri];
    if (c.db.prepare('DELETE FROM music_likes WHERE guild=? AND user=? AND uri=?').run(...params).changes)
      return 'Removed from liked tracks.';
    c.db.prepare('INSERT INTO music_likes VALUES(?,?,?,?)').run(...params, trackName(t));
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
      await p.pause();
      return 'Paused.';
    case 'resume':
      await p.resume();
      return 'Resumed.';
    case 'leave':
      await p.destroy('Requested disconnect');
      return 'Disconnected.';
    case 'skip':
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
    return lists.map((row) => row.name + ' · ' + row.n + ' tracks').join('\n') || 'No playlists.';
  }
  const name = i.options.getString('list', true).trim().toLowerCase();
  if (!name) fail('Enter a playlist name.');
  const rows = db
    .prepare('SELECT id,query FROM music_playlists WHERE guild=? AND user=? AND name=? ORDER BY id')
    .all(g, u, name);
  if (action === 'add') {
    const value = i.options.getString('query', true).trim();
    queryFor(value, c.config.integrations?.musicLibrary);
    const lists = db
      .prepare('SELECT COUNT(DISTINCT name) AS n FROM music_playlists WHERE guild=? AND user=?')
      .get(g, u);
    if (!rows.length && lists.n >= 20) fail('You can save 20 playlists.');
    if (rows.length >= 20) fail('A playlist holds 20 tracks.');
    db.prepare('INSERT INTO music_playlists(guild,user,name,query) VALUES(?,?,?,?)').run(g, u, name, value);
    return 'Track saved to ' + name + '.';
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
  if (action === 'show') return rows.map((r, n) => n + 1 + '. ' + r.query.slice(0, 84)).join('\n');
  if (locks.has(g)) fail('Another music request is in progress.');
  locks.add(g);
  let completed = 0;
  try {
    for (const row of rows) {
      try {
        const result = await act(i, c, 'play', { query: row.query });
        if (!result.startsWith('Queued')) break;
        completed++;
      } catch (error) {
        if (!completed) throw error;
        break;
      }
    }
  } finally {
    locks.delete(g);
  }
  return 'Queued ' + completed + ' of ' + rows.length + ' playlist entries.';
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
    if (i.options.getSubcommand() === 'lyrics') {
      const text = await lyrics(i, c, i.options.getString('track'));
      return i.editReply({ files: [{ attachment: Buffer.from(text), name: 'lyrics.txt' }] });
    }
    const result = await operate(i, c, i.options.getSubcommand(), {
      query: i.options.getString('query'),
      number: i.options.getInteger('number'),
      to: i.options.getInteger('to'),
      mode: i.options.getString('mode'),
    });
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
  }
  await m.channel.send({ content, allowedMentions: { parse: [] } });
  return true;
}
module.exports = {
  init,
  ready,
  message,
  textCommand: message,
  commands: [command],
  queryFor,
  operate,
  playlist,
  standalone,
  aliases,
};

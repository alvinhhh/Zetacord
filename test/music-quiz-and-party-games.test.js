'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { createCanvas, loadImage } = require('@napi-rs/canvas');
const { ChannelType, Collection, MessageFlags, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const economy = require('../src/engagement/store');
const music = require('../src/music');
const musicQuiz = require('../src/music-quiz');
const fuzzy = require('../src/music-quiz/fuzzy');
const wordle = require('../src/games/wordle');
const boardgame = require('../src/games/boardgame');
const cards = require('../src/games/cards');
const poker = require('../src/games/poker');
const party = require('../src/games/party');

const guildId = '100000000000000001';
const config = { server: { id: guildId }, client: { prefix: '!', color: '#5865F2' }, role: {}, integrations: {} };

function makeDb(t, ...modules) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  economy.init(db);
  for (const mod of modules) mod.init(db);
  return db;
}

function seedCoins(db, userId, amount) {
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
  db.prepare('UPDATE engagement_members SET coins=? WHERE guild_id=? AND user_id=?').run(amount, guildId, userId);
}

function isPng(buf) {
  return Buffer.isBuffer(buf) && [...buf.subarray(0, 8)].join(',') === '137,80,78,71,13,10,26,10';
}

test('music interactive controller renders unique custom IDs and handles button controls', async (t) => {
  const db = makeDb(t, music);
  const track1 = { info: { title: 'Track One', author: 'Artist A', duration: 200000, uri: 'https://youtube.com/watch?v=1' } };
  const track2 = { info: { title: 'Track Two', author: 'Artist B', duration: 180000, uri: 'https://youtube.com/watch?v=2' } };
  const queueTracks = [track2];
  let paused = false;
  let repeatMode = 'off';
  let skipped = 0;

  const player = {
    voiceChannelId: 'v1',
    connected: true,
    get paused() { return paused; },
    get repeatMode() { return repeatMode; },
    position: 45000,
    volume: 60,
    queue: {
      current: track1,
      tracks: queueTracks,
      shuffle: async () => {},
    },
    pause: async () => { paused = true; },
    resume: async () => { paused = false; },
    skip: async () => { skipped += 1; },
    setRepeatMode: async (m) => { repeatMode = m; },
    destroy: async () => {},
  };

  for (const view of ['now', 'queue']) {
    const rendered = music.renderController(player, config, view, 1);
    const ids = rendered.components.flatMap((row) => row.toJSON().components.map((b) => b.custom_id));
    assert.equal(new Set(ids).size, ids.length, `duplicate custom_ids in ${view} controller`);
  }

  const voice = {
    type: ChannelType.GuildVoice,
    id: 'v1',
    permissionsFor: () => ({ has: () => true }),
    members: new Collection([['u1', { user: { bot: false } }]]),
  };
  const updates = [];
  const replies = [];
  const manager = { nodeManager: { leastUsedNodes: () => [{}] }, getPlayer: () => player };
  const makeBtn = (customId) => ({
    customId,
    isButton: () => true,
    guild: { id: guildId, members: { me: {} } },
    channel: { id: 'c1', isSendable: () => true, permissionsFor: () => ({ has: () => true }), send: async (p) => updates.push(p) },
    member: { id: 'u1', user: { username: 'DJ' }, voice: { channel: voice }, roles: { cache: new Map() }, permissions: { has: () => true } },
    message: { flags: { bitfield: MessageFlags.Ephemeral }, embeds: [{ title: 'Now playing' }] },
    update: async (p) => updates.push(p),
    reply: async (p) => replies.push(p),
  });

  const ctx = { db, config, musicManager: manager };
  assert.equal(await music.component(makeBtn('zeta:music:toggle'), ctx), true);
  assert.equal(paused, true);
  assert.equal(await music.component(makeBtn('zeta:music:loop'), ctx), true);
  assert.equal(repeatMode, 'track');
  assert.equal(await music.component(makeBtn('zeta:music:skip'), ctx), true);
  assert.equal(skipped, 1);
  let stopped = 0;
  player.stopPlaying = async () => { stopped += 1; };
  queueTracks.length = 0;
  assert.equal(await music.component(makeBtn('zeta:music:skip'), ctx), true);
  assert.equal(stopped, 1);
  assert.equal(await music.component(makeBtn('zeta:music:like'), ctx), true);
  assert.equal(replies.at(-1).flags, MessageFlags.Ephemeral);
  assert.match(replies.at(-1).content, /Added to liked tracks/);
});

test('music controller labels providers, safely previews tracks and only predicts a finite queue', () => {
  const libraryUri = 'http://private-library:8080/track.ogg';
  const settings = { ...config, integrations: { musicLibrary: { Intro: libraryUri } } };
  const song = (title, uri, duration = 60_000) => ({ info: { title, uri, duration } });
  const tracks = [
    song('First', 'https://open.spotify.com/track/demo'),
    song('Second', 'https://music.apple.com/us/album/example/123'),
    song('Third', 'https://soundcloud.com/example/track'),
    song(libraryUri, libraryUri),
  ];
  const player = {
    queue: { current: song('**Demo**\n[bad](x)', 'https://youtu.be/demo', 140_000), tracks },
    position: 20_000, volume: 0, filterManager: { filters: { nightcore: true }, data: { timescale: { speed: 1.5 } } },
  };
  const now = music.renderController(player, settings).embeds[0].toJSON();
  assert.match(now.description, /YouTube/);
  assert.ok(now.description.includes(music.safeMarkdown(player.queue.current.info.title)));
  assert.match(now.description, /0:20 ━+●─+ 2:20/);
  assert.deepEqual(now.fields.slice(0, 3).map((f) => f.value), ['0%', 'off', 'Nightcore']);
  assert.match(now.fields[3].value, /First.*Spotify\n.*Second.*Apple Music\n.*Third.*SoundCloud/);
  assert.match(now.fields[3].value, /4 queued · 4:00 · Ends <t:\d+:R>/);
  const queue = music.renderController(player, settings, 'queue', 99, null, true);
  assert.match(queue.embeds[0].data.description, /Intro.*Library/);
  assert.doesNotMatch(JSON.stringify(queue), /private-library|zeta:music:pin/);
  player.paused = true;
  assert.match(music.renderController(player, settings, 'queue').embeds[0].data.description, /4:00 left/);
  player.paused = false;
  player.repeatMode = 'track';
  assert.doesNotMatch(JSON.stringify(music.renderController(player, settings)), /Ends <t:/);
  player.repeatMode = 'off';
  player.queue.current.info.isStream = true;
  assert.match(music.renderController(player, settings).embeds[0].data.description, /LIVE · 0:20/);
  assert.doesNotMatch(JSON.stringify(music.renderController(player, settings)), /Ends <t:/);
  tracks.push(...Array(30).fill(song('**__~'.repeat(50), 'https://youtu.be/demo')));
  const page = music.renderController(player, settings, 'queue', 2);
  assert.match(page.embeds[0].data.title, /Page 2\/4/);
  assert.ok(page.embeds[0].toJSON().description.length <= 4096);
  assert.equal(page.components[1].toJSON().components[0].custom_id, 'zeta:music:qprev:1');
});

test('partial Spotify imports and saved lists identify missed tracks without blocking read-only controls', async (t) => {
  const db = makeDb(t, music);
  const link = 'https://open.spotify.com/album/4m2880jivSbbyEGAKfITCa';
  const html = `<script id="__NEXT_DATA__" type="application/json">${JSON.stringify({
    props: { pageProps: { state: { data: { entity: {
      type: 'album', name: 'Test', trackList: [{ title: 'Found' }, { title: 'Missing' }],
    } } } } },
  })}</script>`;
  const fetch = async (url) => url.startsWith('https://spotify.link/')
    ? { url: link } : { ok: true, url, headers: { get: () => null }, text: async () => html };
  const voice = { type: ChannelType.GuildStageVoice, id: 'v', permissionsFor: () => ({ has: () => true }) };
  const suppressed = [];
  const i = {
    guild: { id: guildId, members: { me: { voice: { setSuppressed: async (flag) => suppressed.push(flag) } } } },
    member: { id: 'u', user: { username: 'A' }, voice: { channel: voice } },
    user: { id: 'u' }, options: { getString: () => 'mix' },
  };
  const gate = Promise.withResolvers();
  const search = async ({ query, source }) => {
    if (query === 'Delayed') await gate.promise;
    if (query === link || source === 'spsearch') return { loadType: 'error', tracks: [] };
    if (query === 'Missing') return { loadType: 'empty', tracks: [] };
    return { loadType: 'search', tracks: [{ info: { title: query, sourceName: 'youtube' } }] };
  };
  const tracks = [];
  const player = { voiceChannelId: 'v', connected: true, playing: true, search, queue: { tracks, add: async (rows) => tracks.push(...rows) } };
  const c = { config, db, fetch, musicManager: { getPlayer: () => player, nodeManager: { leastUsedNodes: () => [{ search }] } } };
  const short = { query: 'https://spotify.link/album' };
  assert.match(await music.operate(i, c, 'search', short), /1 track was unavailable.*music search/);
  assert.match(await music.operate(i, c, 'play', short), /Queued 1 track.*\n1 track was unavailable/);
  assert.match(music.renderController(player, config).embeds[0].data.fields.at(-1).value, /Spotify · YouTube match/);
  assert.deepEqual(suppressed, [false]);
  for (const query of ['Found', 'Missing', 'sp:Song']) {
    db.prepare('INSERT INTO music_playlists(guild,user,name,query) VALUES(?,?,?,?)').run(guildId, 'u', 'mix', query);
  }
  const feedback = await music.playlist(i, c, 'play');
  assert.match(feedback, /Queued 1 of 3.*\nSkipped positions 2, 3/);
  assert.match(feedback, /public Spotify link.*SPOTIFY_CLIENT_ID/);
  const pending = music.operate(i, c, 'play', { query: 'Delayed' });
  try {
    assert.equal(music.isLocked(guildId), true);
    assert.match(await music.operate(i, c, 'queue', {}), /queued/);
    await assert.rejects(music.operate(i, c, 'play', { query: 'Other' }), /in progress/);
  } finally {
    gate.resolve();
    await pending;
  }
  assert.equal(music.isLocked(guildId), false);
});

test('music quiz fuzzy matching accepts close typos, similar names, accents, and cleans video noise', () => {
  const yt = fuzzy.parseTrackMetadata({
    info: {
      title: 'Daft Punk - Around The World (Official Music Video Remastered 2023)',
      author: 'Daft Punk - Topic',
    },
  });
  assert.equal(yt.displayTitle, 'Around The World');
  assert.equal(yt.displayArtist, 'Daft Punk');
  assert.equal(fuzzy.evaluateGuess('around the world', yt).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('aroudn the wrld', yt).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('around world', yt).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('daft pnk', yt).matchedArtist, true);

  const combined = fuzzy.evaluateGuess('daft pnk aroud the world', yt);
  assert.equal(combined.matchedTitle, true);
  assert.equal(combined.matchedArtist, true);

  const feat = fuzzy.parseTrackMetadata({
    info: {
      title: 'ROSÉ & Bruno Mars - APT. (Official Music Video)',
      author: 'ROSÉ',
    },
  });
  assert.equal(fuzzy.evaluateGuess('rose', feat).matchedArtist, true);
  assert.equal(fuzzy.evaluateGuess('bruno marz', feat).matchedArtist, true);
  assert.equal(fuzzy.evaluateGuess('apt', feat).matchedTitle, true);

  const queen = fuzzy.parseTrackMetadata({
    info: { title: 'Bohemian Rhapsody (Remastered 2011)', author: 'Queen Official' },
  });
  assert.equal(fuzzy.evaluateGuess('bohemain rapsody', queen).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('quen', queen).matchedArtist, true);

  const weeknd = fuzzy.parseTrackMetadata({
    info: { title: 'Blinding Lights (Audio)', author: 'The WeekndVEVO' },
  });
  assert.equal(fuzzy.evaluateGuess('weeknd', weeknd).matchedArtist, true);
  assert.equal(fuzzy.evaluateGuess('blindng lites', weeknd).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('dafft punk', yt).matchedArtist, true);

  assert.equal(fuzzy.evaluateGuess('totally wrong song name', yt).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('hello world', yt).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('the', yt).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('hi', yt).matchedTitle, false);

  const remaster = fuzzy.parseTrackMetadata({
    info: { title: 'Bohemian Rhapsody - Remastered 2011', author: 'Queen' },
  });
  assert.equal(remaster.displayTitle, 'Bohemian Rhapsody');
  assert.equal(fuzzy.evaluateGuess('bohemian rhapsody', remaster).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('remastered 2011', remaster).matchedTitle, false);

  const jp = fuzzy.parseTrackMetadata({ info: { title: 'アイドル', author: 'YOASOBI' } });
  assert.equal(fuzzy.evaluateGuess('アイドル', jp).matchedTitle, true);
  const et = fuzzy.parseTrackMetadata({ info: { title: 'E.T.', author: 'Katy Perry' } });
  assert.equal(fuzzy.evaluateGuess('et', et).matchedTitle, true);

  const stay = fuzzy.parseTrackMetadata({ info: { title: 'Stay', author: 'Rihanna' } });
  for (const wrong of ['stan', 'star', 'slay', 'say', 'i say so']) {
    assert.equal(fuzzy.evaluateGuess(wrong, stay).matchedTitle, false, `${wrong} should not match Stay`);
  }
  const pokerFace = fuzzy.parseTrackMetadata({ info: { title: 'Poker Face', author: 'Lady Gaga' } });
  assert.equal(fuzzy.evaluateGuess('joker face', pokerFace).matchedTitle, false);
  const stairway = fuzzy.parseTrackMetadata({ info: { title: 'Stairway to Heaven', author: 'Led Zeppelin' } });
  assert.equal(fuzzy.evaluateGuess('stairway to hell', stairway).matchedTitle, false);
  const ewf = fuzzy.parseTrackMetadata({ info: { title: 'September', author: 'Earth, Wind & Fire' } });
  assert.equal(fuzzy.evaluateGuess('this song is fire', ewf).matchedArtist, false);
  const acdc = fuzzy.parseTrackMetadata({ info: { title: 'Back in Black', author: 'AC/DC' } });
  assert.equal(fuzzy.evaluateGuess('i like dc comics', acdc).matchedArtist, false);
  const walker = fuzzy.parseTrackMetadata({ info: { title: 'Faded', author: 'Alan Walker' } });
  assert.equal(fuzzy.evaluateGuess('jaded', walker).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('alan parker', walker).matchedArtist, false);
  const closer = fuzzy.parseTrackMetadata({ info: { title: 'Closer', author: 'Usher' } });
  assert.equal(fuzzy.evaluateGuess('loser', closer).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('user', closer).matchedArtist, false);
  const sorry = fuzzy.parseTrackMetadata({ info: { title: 'Sorry', author: 'Blur' } });
  assert.equal(fuzzy.evaluateGuess('worry', sorry).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('blue', sorry).matchedArtist, false);

  const vevo1 = fuzzy.parseTrackMetadata({ info: { title: 'Luis Fonsi - Despacito ft. Daddy Yankee', author: 'LuisFonsiVEVO' } });
  assert.equal(vevo1.displayTitle, 'Despacito');
  assert.equal(fuzzy.evaluateGuess('despacito', vevo1).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('luis fonsi', vevo1).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('luis fonsi', vevo1).matchedArtist, true);

  const lyricsCh = fuzzy.parseTrackMetadata({ info: { title: 'Rick Astley - Never Gonna Give You Up (Lyrics)', author: '7clouds' } });
  assert.equal(fuzzy.evaluateGuess('never gonna give you up', lyricsCh).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('rick astley', lyricsCh).matchedArtist, true);

  const katy = fuzzy.parseTrackMetadata({ info: { title: 'Katy Perry - E.T. ft. Kanye West', author: 'KatyPerryVEVO' } });
  assert.equal(fuzzy.evaluateGuess('et', katy).matchedTitle, true);

  const yoasobi = fuzzy.parseTrackMetadata({ info: { title: 'YOASOBI「アイドル」 Official Music Video', author: 'Ayase / YOASOBI' } });
  assert.equal(fuzzy.evaluateGuess('アイドル', yoasobi).matchedTitle, true);

  const bts = fuzzy.parseTrackMetadata({ info: { title: "BTS (방탄소년단) '봄날 (Spring Day)' Official MV", author: 'HYBE LABELS' } });
  assert.equal(fuzzy.evaluateGuess('봄날', bts).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('spring day', bts).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('bts', bts).matchedArtist, true);

  const lisa = fuzzy.parseTrackMetadata({ info: { title: 'LiSA『紅蓮華』 -MUSiC CLiP-', author: 'LiSA' } });
  assert.equal(fuzzy.evaluateGuess('紅蓮華', lisa).matchedTitle, true);

  const iu = fuzzy.parseTrackMetadata({ info: { title: '[MV] IU(아이유) _ Blueming(블루밍)', author: '1theK' } });
  assert.equal(fuzzy.evaluateGuess('blueming', iu).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('블루밍', iu).matchedTitle, true);

  const inTheEnd = fuzzy.parseTrackMetadata({ info: { title: 'In the End', author: 'Linkin Park' } });
  assert.equal(fuzzy.evaluateGuess('end', inTheEnd).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('the end', inTheEnd).matchedTitle, false);
  const takeOnMe = fuzzy.parseTrackMetadata({ info: { title: 'Take On Me', author: 'a-ha' } });
  assert.equal(fuzzy.evaluateGuess('take me', takeOnMe).matchedTitle, false);
  assert.equal(fuzzy.evaluateGuess('ha', takeOnMe).matchedArtist, false);
  const ewfNoComma = fuzzy.parseTrackMetadata({ info: { title: 'September', author: 'Earth Wind & Fire' } });
  assert.equal(fuzzy.evaluateGuess('fire', ewfNoComma).matchedArtist, false);
  const billie = fuzzy.parseTrackMetadata({ info: { title: 'Billie Jean', author: 'Michael Jackson' } });
  assert.equal(fuzzy.evaluateGuess('billy jean', billie).matchedTitle, true);
  const wembley = fuzzy.parseTrackMetadata({ info: { title: 'We Will Rock You Live at Wembley', author: 'Queen' } });
  assert.equal(fuzzy.evaluateGuess('we will rock you', wembley).matchedTitle, true);
  const cafe = fuzzy.parseTrackMetadata({ info: { title: 'Café', author: 'Léa' } });
  assert.equal(fuzzy.evaluateGuess('cafe\u0301', cafe).matchedTitle, true);
  assert.equal(fuzzy.evaluateGuess('le\u0301a', cafe).matchedArtist, true);
});

test('music quiz scoring, round advancement and leaderboard coin payouts work end to end', async (t) => {
  const db = makeDb(t, musicQuiz);
  const posted = [];
  const track = { info: { title: 'Rick Astley - Never Gonna Give You Up (Official Video)', author: 'Rick Astley', duration: 213000, isSeekable: true } };
  const session = {
    id: 'q1',
    guildId,
    channelId: 'c1',
    channel: { send: async (p) => posted.push(p) },
    voiceChannelId: 'v1',
    hostId: 'u1',
    player: { play: async () => {}, stopPlaying: async () => {} },
    playlistName: '80s Hits',
    tracks: [track],
    totalRounds: 1,
    clipSeconds: 20,
    round: 1,
    current: {
      round: 1,
      track,
      meta: fuzzy.parseTrackMetadata(track),
      startedAt: Date.now() - 2000,
      titleSolvedBy: null,
      artistSolvedBy: null,
      skipVotes: new Set(),
      hasArtist: true,
    },
    transitioning: false,
    scores: new Map(),
    guessCounts: new Map(),
    participants: new Set(['u1', 'u2']),
    bestMs: new Map(),
    timer: null,
    ended: false,
  };
  musicQuiz.sessions.set(guildId, session);
  t.after(() => musicQuiz.stopAll());

  assert.deepEqual(music.queryFor('Halo: Reach theme'), { query: 'Halo: Reach theme', source: 'ytsearch' });
  assert.deepEqual(music.queryFor('AM:PM'), { query: 'AM:PM', source: 'ytsearch' });
  assert.deepEqual(music.queryFor('Spotify: the musical'), { query: 'Spotify: the musical', source: 'ytsearch' });
  assert.deepEqual(music.queryFor('library: of congress song'), { query: 'library: of congress song', source: 'ytsearch' });
  assert.deepEqual(music.queryFor('<https://youtu.be/abc>'), { query: 'https://youtu.be/abc' });
  assert.deepEqual(music.queryFor('youtube.com/watch?v=abc'), { query: 'https://youtube.com/watch?v=abc' });
  assert.deepEqual(music.queryFor('spotify:user:alice:playlist:37i9dQZF1DXcBWIGoYBM5M'), {
    query: 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M',
  });
  await assert.rejects(
    music.operate({ guild: { id: guildId }, member: { id: 'u1' } }, { db, config }, 'now', {}),
    /Music Quiz is currently running/,
  );

  const wrong = await musicQuiz.submitGuess(session, 'u1', 'darude sandstorm', { db, config });
  assert.equal(wrong.hit, false);

  const artistHit = await musicQuiz.submitGuess(session, 'u2', 'rick astly', { db, config });
  assert.equal(artistHit.hit, true);
  assert.equal(artistHit.gained, 1);

  const dupArtist = await musicQuiz.submitGuess(session, 'u1', 'rick astley', { db, config });
  assert.equal(dupArtist.hit, false);
  assert.equal(dupArtist.alreadySolved, true);

  const right = await musicQuiz.submitGuess(session, 'u1', 'never gona give you up', { db, config });
  assert.equal(right.hit, true);
  assert.equal(right.roundSolved, true);
  assert.equal(right.gained, 3);

  const stat = db.prepare('SELECT * FROM music_quiz_stats WHERE guild_id=? AND user_id=?').get(guildId, 'u1');
  assert.equal(stat.wins, 1);
  assert.equal(stat.points, 3);
  assert.equal(economy.member(db, guildId, 'u1').coins, 95);
  assert.equal(economy.member(db, guildId, 'u2').coins, 15);
  const reveal = posted.at(-2).embeds[0].toJSON();
  assert.match(reveal.description, /Never Gonna Give You Up/);
  assert.match(reveal.fields[0].value, /🥇 <@u1>.*3 pts/);
  assert.match(reveal.fields[0].value, /🥈 <@u2>.*1 pt/);
  assert.match(posted.at(-1).embeds[0].data.description, /🥇 <@u1>.*95 coins/);
  assert.ok(posted.every((payload) => payload.allowedMentions.parse.length === 0));
});

test('quiz prompts explain bonuses, ties share places, and a slow skip cannot reveal a new round', async (t) => {
  const db = makeDb(t, musicQuiz);
  t.after(() => musicQuiz.stopAll());
  const messages = [];
  const track = { info: { title: 'Around the World', author: 'Daft Punk', duration: 180000, isSeekable: true } };
  const player = { connected: true, queue: { tracks: [] }, play: async () => {}, stopPlaying: async () => {} };
  const node = { search: async () => ({ loadType: 'playlist', tracks: [track, track] }) };
  const c = { db, config, musicManager: { getPlayer: () => player, nodeManager: { leastUsedNodes: () => [node] } } };
  const voice = { id: 'v', type: ChannelType.GuildVoice, permissionsFor: () => ({ has: () => true }) };
  const caller = {
    guildId, guild: { members: { me: {} } }, user: { id: 'host', username: 'Host' },
    channelId: 'channel', channel: { isSendable: () => true, send: async (p) => messages.push(p) },
    member: { voice: { channel: voice } },
    options: { getSubcommand: () => 'start', getString: () => 'Mix', getInteger: () => null },
    deferReply: async () => {}, editReply: async (p) => assert.match(p.content, /Only 2 tracks loaded/),
  };
  await musicQuiz.commands[0].execute(caller, c);
  const session = musicQuiz.sessions.get(guildId);
  const round = messages[0].embeds[0].toJSON();
  assert.match(round.description, /Title \+2.*Fast \+1.*8s or less.*Artist \+1/);
  assert.doesNotMatch(round.description, /Daft Punk|Around the World/);
  assert.match(round.footer.text, /Round 1\/2.*━.*─/);
  const gate = Promise.withResolvers();
  const delayed = musicQuiz.component({
    ...caller, isButton: () => true, customId: `zeta:mquiz:skip:${session.id}:1`, reply: () => gate.promise,
  }, c);
  session.scores = new Map([['a', 4], ['b', 4], ['c', 2], ['d', 1]]);
  const notHere = await musicQuiz.submitGuess(session, 'visitor', 'Around the World', c, { voice: { channelId: 'elsewhere' } });
  assert.equal(notHere.notInVoice, true);
  const now = Date.now();
  t.mock.method(Date, 'now', () => now);
  session.current.startedAt = now - 8000;
  assert.equal((await musicQuiz.submitGuess(session, 'host', 'Around the World', c)).gained, 3);
  await musicQuiz.submitGuess(session, 'd', 'Daft Punk', c);
  assert.equal(session.round, 2);
  gate.resolve();
  await delayed;
  assert.equal(session.current.round, 2);
  const leaders = messages.find((msg) => msg.embeds?.[0].data.title === 'Round solved!').embeds[0].data.fields[0].value;
  assert.match(leaders, /🥇 <@a>.*\n🥇 <@b>.*\n🥉 <@host>/);
  assert.doesNotMatch(leaders, /<@c>|<@d>/);
  session.current.startedAt = now - 8001;
  assert.equal((await musicQuiz.submitGuess(session, 'c', 'Around the World', c)).gained, 2);
  await musicQuiz.submitGuess(session, 'd', 'Daft Punk', c);
  assert.equal(musicQuiz.isActive(guildId), false);
  assert.match(messages.at(-1).embeds[0].data.author.name, /3 tied for first/);
  assert.equal(db.prepare('SELECT SUM(wins) AS n FROM music_quiz_stats').get().n, 3);
  const solo = musicQuiz.recordResults(db, guildId, new Map([['solo', 80]]), new Map());
  assert.equal(solo.payouts[0].coins, 0);
  const cap = musicQuiz.recordResults(db, guildId, new Map([['a', 50], ['b', 50]]), new Map());
  assert.equal(cap.payouts[0].coins, 140);
  assert.equal(economy.member(db, guildId, 'a').coins, 250);
});

test('wordle handles duplicate letters, PNG rendering, streaks and daily coin rewards', async (t) => {
  const db = makeDb(t, wordle);
  assert.deepEqual(wordle.scoreGuess('allee', 'apple'), ['green', 'yellow', 'gray', 'gray', 'green']);
  assert.deepEqual(wordle.scoreGuess('apple', 'apple'), ['green', 'green', 'green', 'green', 'green']);

  const day = new Date(Date.UTC(2026, 11, 6, 12, 0, 0));
  const daily = wordle.dailyWordFor(day, db, guildId);
  assert.equal(wordle.dailyWordFor(day, db, guildId).word, daily.word);
  const png = wordle.renderBoard(['crane', daily.word], daily.word, 'Daily Wordle');
  assert.equal(isPng(png), true);
  assert.equal(png.readUInt32BE(16), 460);
  assert.equal(png.readUInt32BE(20), 560);

  const otherWord = daily.word === 'crane' ? 'slate' : 'crane';
  const g1 = wordle.submitWord(db, guildId, 'u1', otherWord, 'daily', day);
  assert.equal(g1.status, 'playing');
  assert.throws(() => wordle.submitWord(db, guildId, 'u1', otherWord, 'daily', day), /already guessed/);
  assert.throws(() => wordle.submitWord(db, guildId, 'u1', 'zzzzz', 'daily', day), /valid 5-letter/);

  const g2 = wordle.submitWord(db, guildId, 'u1', daily.word, 'daily', day);
  assert.equal(g2.status, 'won');
  assert.equal(g2.coinsAwarded, 90);
  assert.equal(economy.member(db, guildId, 'u1').coins, 90);
  assert.equal(wordle.emojiGrid(g2.guesses, daily.word).split('\n')[1], '🟩🟩🟩🟩🟩');
  assert.throws(() => wordle.submitWord(db, guildId, 'u1', 'audio', 'daily', day), /already finished/);
  assert.throws(() => wordle.submitWord(db, guildId, 'u1', 'qzaxy', 'daily', day), /valid 5-letter/);

  const jan1 = new Date(Date.UTC(2026, 0, 1, 12));
  const jan2 = new Date(Date.UTC(2026, 0, 2, 12));
  const jan4 = new Date(Date.UTC(2026, 0, 4, 12));
  wordle.submitWord(db, guildId, 'u2', wordle.dailyWordFor(jan1, db, guildId).word, 'daily', jan1);
  wordle.submitWord(db, guildId, 'u2', wordle.dailyWordFor(jan2, db, guildId).word, 'daily', jan2);
  let u2Stats = db.prepare('SELECT * FROM wordle_stats WHERE guild_id=? AND user_id=?').get(guildId, 'u2');
  assert.equal(u2Stats.streak, 2);
  wordle.submitWord(db, guildId, 'u2', wordle.dailyWordFor(jan4, db, guildId).word, 'daily', jan4);
  u2Stats = db.prepare('SELECT * FROM wordle_stats WHERE guild_id=? AND user_id=?').get(guildId, 'u2');
  assert.equal(u2Stats.streak, 1);
  assert.equal(u2Stats.max_streak, 2);

  await wordle.commands[0].execute(
    {
      guildId,
      user: { id: 'u2' },
      createdAt: jan4,
      options: { getSubcommand: () => 'play', getString: () => 'random' },
      reply: async () => {},
    },
    { db, config },
  );
  const rndRow = db.prepare("SELECT * FROM wordle_games WHERE guild_id=? AND user_id='u2' AND mode='random'").get(guildId);
  wordle.submitWord(db, guildId, 'u2', rndRow.answer, 'random', jan4, rndRow.day_key);
  u2Stats = db.prepare('SELECT * FROM wordle_stats WHERE guild_id=? AND user_id=?').get(guildId, 'u2');
  assert.equal(u2Stats.streak, 1);
  assert.equal(u2Stats.played, 3);
  assert.equal(u2Stats.practice_wins, 1);
  assert.throws(() => wordle.submitWord(db, guildId, 'u2', 'crane', 'random', jan4, rndRow.day_key), /expired or already finished/);
});

test('Wordle keyboard preserves the strongest clue and sharing never includes the solution', async (t) => {
  const db = makeDb(t, wordle);
  const img = await loadImage(wordle.renderBoard(['crane', 'allee'], 'apple'));
  const canvas = createCanvas(img.width, img.height);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const pixel = (x, y) => [...ctx.getImageData(x, y, 1, 1).data];
  const green = pixel(94, 120);
  const yellow = pixel(154, 120);
  const gray = pixel(214, 120);
  assert.deepEqual(pixel(112, 432), green, 'E keeps green over the duplicate gray E');
  assert.deepEqual(pixel(392, 474), yellow, 'L keeps yellow over the duplicate gray L');
  assert.deepEqual(pixel(177, 516), gray, 'C is gray on the last keyboard row');
  assert.equal(new Set([green, yellow, gray, pixel(26, 432)].map(String)).size, 4);

  const date = new Date(Date.UTC(2026, 11, 12, 12));
  const daily = wordle.dailyWordFor(date, db, guildId);
  wordle.submitWord(db, guildId, 'u', daily.word, 'daily', date);
  const published = [];
  const replies = [];
  let embeds = true;
  const interaction = {
    guildId, user: { id: 'u', username: 'Wordsmith' }, guild: { members: { me: {} } }, member: {},
    channel: {
      isSendable: () => true, send: async (p) => published.push(p),
      permissionsFor: () => ({ has: (perm) => perm !== P.EmbedLinks || embeds }),
    },
    options: { getSubcommand: () => 'share', getString: () => 'daily' },
    reply: async (p) => replies.push(p),
  };
  await wordle.commands[0].execute(interaction, { db, config });
  embeds = false;
  await wordle.commands[0].execute(interaction, { db, config });
  assert.match(published[0].embeds[0].toJSON().description, /1\/6.*\n\n🟩🟩🟩🟩🟩/);
  assert.match(published[1].content, /🟩🟩🟩🟩🟩/);
  for (const payload of published) {
    assert.deepEqual(payload.allowedMentions.parse, []);
    assert.equal(payload.files, undefined);
    assert.ok(!JSON.stringify(payload).includes(daily.word.toUpperCase()));
  }
  interaction.options = { ...interaction.options, getSubcommand: () => 'stats', getUser: () => null };
  await wordle.commands[0].execute(interaction, { db, config });
  assert.match(replies.at(-1).embeds[0].data.fields.at(-1).value, /1  █{12}  1/);
  assert.ok(replies.every((reply) => reply.flags === MessageFlags.Ephemeral));
});

test('board highlights distinguish last and winning moves and never expose untargeted ships', () => {
  const state = boardgame.createEmptyConnect4();
  let result;
  for (let col = 0; col < 4; col++) result = boardgame.dropDisc(state.board, col, 1);
  const render = () => boardgame.renderConnect4(state, 'Red', 'Yellow');
  const plain = render();
  state.last = [result.row, 3];
  const last = render();
  assert.ok(!plain.equals(last));
  state.winCells = result.winCells;
  state.winner = 1;
  const win = render();
  state.last = null;
  assert.ok(!win.equals(render()), 'last move is marked even when it wins');

  const bs = boardgame.createBattleshipState();
  const alternate = structuredClone(bs);
  alternate.fleets[2] = alternate.fleets[2].map((ship) => ({
    ...ship, cells: ship.cells.map(([row, col]) => [col, row]),
  }));
  const radar = (s) => boardgame.renderBattleshipPrivate(s, 1);
  assert.ok(radar(bs).equals(radar(alternate)), 'unhit rival positions remain hidden');
  assert.ok(boardgame.renderBattleshipStatus(bs, 'P1', 'P2').equals(boardgame.renderBattleshipStatus(alternate, 'P1', 'P2')));
  const target = bs.fleets[2].at(-1);
  const coordinate = ([row, col]) => 'ABCDEFGH'[row] + (col + 1);
  boardgame.fireBattleship(bs, 1, coordinate(target.cells[0]));
  const hit = radar(bs);
  assert.equal(boardgame.fireBattleship(bs, 1, coordinate(target.cells[1])).sunkName, target.name);
  assert.ok(!hit.equals(radar(bs)));
});

test('boardgame supports Connect 4 wins, Battleship fleets/shots, PNGs and wager escrow', async (t) => {
  const db = makeDb(t, boardgame);
  const c4 = boardgame.createEmptyConnect4();
  for (let col = 0; col < 3; col++) {
    assert.equal(boardgame.dropDisc(c4.board, col, 1).winner, null);
  }
  const win = boardgame.dropDisc(c4.board, 3, 1);
  assert.equal(win.winner, 1);
  assert.equal(win.winCells.length, 4);
  c4.winCells = win.winCells;
  assert.equal(isPng(boardgame.renderConnect4(c4, 'Alice', 'Bob')), true);

  const bs = boardgame.createBattleshipState();
  const totalShipCells = bs.fleets[2].reduce((n, s) => n + s.cells.length, 0);
  assert.equal(totalShipCells, 17);
  assert.equal(isPng(boardgame.renderBattleshipPrivate(bs, 1)), true);
  assert.equal(isPng(boardgame.renderBattleshipStatus(bs, 'Alice', 'Bob')), true);

  const [r, c] = bs.fleets[2][4].cells[0];
  const coord = `${'ABCDEFGH'[r]}${c + 1}`;
  const hit1 = boardgame.fireBattleship(bs, 1, coord);
  assert.equal(hit1.hit, true);
  assert.ok(boardgame.fireBattleship(bs, 1, coord).error);

  seedCoins(db, 'p1', 500);
  seedCoins(db, 'p2', 500);
  const state = boardgame.createEmptyConnect4();
  db.prepare(`
    INSERT INTO boardgame_matches(id,guild_id,channel_id,message_id,kind,p1,p2,wager,status,state,updated_at)
    VALUES('m1',?, 'c1', 'msg1', 'connect4', 'p1', 'p2', 200, 'pending', ?, ?)
  `).run(guildId, JSON.stringify(state), Date.now());

  const updates = [];
  const click = (customId, userId) =>
    boardgame.component(
      { customId, guildId, user: { id: userId }, isButton: () => true, update: async (p) => updates.push(p), reply: async (p) => updates.push(p) },
      { db },
    );
  await click('zeta:bg:accept:m1', 'p2');
  assert.equal(economy.member(db, guildId, 'p1').coins, 300);
  assert.equal(economy.member(db, guildId, 'p2').coins, 300);
  await click('zeta:bg:resign:m1', 'p2');
  assert.equal(economy.member(db, guildId, 'p1').coins, 700);
  assert.equal(economy.member(db, guildId, 'p2').coins, 300);

  seedCoins(db, 'rich', economy.MAX);
  seedCoins(db, 'opp', 100);
  const bsCapState = boardgame.createBattleshipState();
  bsCapState.expiresAt = Date.now() + 60_000;
  db.prepare(`
    INSERT INTO boardgame_matches(id,guild_id,channel_id,message_id,kind,p1,p2,wager,status,state,updated_at)
    VALUES('mcap',?, 'c1', 'msgcap', 'battleship', 'rich', 'opp', 10, 'pending', ?, ?)
  `).run(guildId, JSON.stringify(bsCapState), Date.now());
  await click('zeta:bg:accept:mcap', 'opp');
  await click('zeta:bg:resign:mcap', 'opp');
  assert.equal(economy.member(db, guildId, 'rich').coins, economy.MAX);
  assert.equal(db.prepare('SELECT amount FROM boardgame_claims WHERE guild_id=? AND user_id=?').get(guildId, 'rich').amount, 10);
  assert.match(updates.at(-1).content, /won by resignation/);
  assert.match(updates.at(-1).content, /10 held.*boardgame claim/);
  const claim = () => boardgame.commands[0].execute({
    guildId, user: { id: 'rich' }, options: { getSubcommand: () => 'claim' }, reply: async (p) => updates.push(p),
  }, { db, config });
  await assert.rejects(claim(), /at the cap/);
  seedCoins(db, 'rich', economy.MAX - 6);
  await claim();
  assert.match(updates.at(-1).content, /6 coins.*4 still held/);
  assert.equal(updates.at(-1).flags, MessageFlags.Ephemeral);
  assert.equal(db.prepare('SELECT amount FROM boardgame_claims WHERE guild_id=? AND user_id=?').get(guildId, 'rich').amount, 4);

  seedCoins(db, 'p3', 200);
  seedCoins(db, 'p4', 200);
  const failAcceptState = boardgame.createEmptyConnect4();
  failAcceptState.expiresAt = Date.now() + 60_000;
  db.prepare(`
    INSERT INTO boardgame_matches(id,guild_id,channel_id,message_id,kind,p1,p2,wager,status,state,updated_at)
    VALUES('mfail',?, 'c1', 'msgfail', 'connect4', 'p3', 'p4', 50, 'pending', ?, ?)
  `).run(guildId, JSON.stringify(failAcceptState), Date.now());
  await assert.rejects(
    boardgame.component(
      {
        customId: 'zeta:bg:accept:mfail',
        guildId,
        user: { id: 'p4' },
        isButton: () => true,
        update: async () => { throw Object.assign(new Error('Missing Permissions'), { code: 50013 }); },
        reply: async () => {},
      },
      { db },
    ),
    /Missing Permissions/,
  );
  assert.equal(economy.member(db, guildId, 'p3').coins, 200);
  assert.equal(economy.member(db, guildId, 'p4').coins, 200);
  assert.equal(db.prepare('SELECT status FROM boardgame_matches WHERE id=?').get('mfail').status, 'canceled');

  const expState = boardgame.createEmptyConnect4();
  expState.expiresAt = Date.now() - 1000;
  db.prepare(`
    INSERT INTO boardgame_matches(id,guild_id,channel_id,message_id,kind,p1,p2,wager,status,state,updated_at)
    VALUES('mexp',?, 'c1', 'msgexp', 'connect4', 'p3', 'p4', 0, 'pending', ?, 0)
  `).run(guildId, JSON.stringify(expState));
  await click('zeta:bg:accept:mexp', 'p4');
  assert.equal(db.prepare('SELECT status FROM boardgame_matches WHERE id=?').get('mexp').status, 'expired');

  const bsDelState = boardgame.createBattleshipState();
  db.prepare(`
    INSERT INTO boardgame_matches(id,guild_id,channel_id,message_id,kind,p1,p2,wager,status,state,updated_at)
    VALUES('mdel',?, 'c1', 'gone-msg', 'battleship', 'p3', 'p4', 0, 'active', ?, ?)
  `).run(guildId, JSON.stringify(bsDelState), Date.now());
  const reposted = [];
  await boardgame.component(
    {
      customId: 'zeta:bg:bsmodal:mdel',
      guildId,
      user: { id: 'p3' },
      isModalSubmit: () => true,
      fields: { getTextInputValue: () => 'A1' },
      channel: {
        id: 'c1',
        messages: { fetch: async () => { throw Object.assign(new Error('Unknown Message'), { code: 10008 }); } },
        send: async (p) => { reposted.push(p); return { id: 'reposted-msg' }; },
      },
      reply: async () => {},
    },
    { db },
  );
  assert.equal(reposted.length, 1);
  assert.equal(db.prepare('SELECT message_id FROM boardgame_matches WHERE id=?').get('mdel').message_id, 'reposted-msg');
});

test('cards module handles Blackjack scoring/PNGs and Uno rules, skips, wilds and wins', async (t) => {
  const db = makeDb(t, cards);
  assert.deepEqual(cards.handValue([{ r: 'A', s: '♠' }, { r: 'K', s: '♥' }]), { total: 21, soft: true, blackjack: true });
  assert.deepEqual(cards.handValue([{ r: 'A', s: '♠' }, { r: '9', s: '♦' }, { r: '5', s: '♣' }]), { total: 15, soft: false, blackjack: false });
  assert.equal(
    isPng(
      cards.renderBlackjackTable({
        phase: 'playing',
        turn: 0,
        dealer: [{ r: '10', s: '♠' }, { r: '7', s: '♥' }],
        players: [{ id: 'u1', name: 'Alice', bet: 100, hand: [{ r: 'A', s: '♣' }, { r: '8', s: '♦' }], status: 'playing' }],
      }),
    ),
    true,
  );

  const deck = cards.buildUnoDeck();
  assert.equal(deck.length, 108);
  assert.equal(cards.canPlayUnoCard({ color: 'red', value: '5' }, { color: 'blue', value: '5' }, 'blue'), true);
  assert.equal(cards.canPlayUnoCard({ color: 'green', value: '7' }, { color: 'blue', value: '5' }, 'blue'), false);
  assert.equal(cards.canPlayUnoCard({ color: 'wild', value: '+4' }, { color: 'blue', value: '5' }, 'blue'), true);

  const match = { id: 'u1', guild_id: guildId, status: 'active' };
  const unoState = {
    phase: 'playing',
    deck: [{ color: 'red', value: '1' }, { color: 'red', value: '2' }, { color: 'red', value: '3' }, { color: 'red', value: '4' }],
    discard: [{ color: 'red', value: '5' }],
    activeColor: 'red',
    dir: 1,
    turn: 0,
    winner: null,
    lastEvent: null,
    players: [
      { id: 'p1', name: 'Alice', hand: [{ color: 'wild', value: '+4' }, { color: 'blue', value: '9' }] },
      { id: 'p2', name: 'Bob', hand: [{ color: 'yellow', value: '3' }] },
    ],
  };
  assert.equal(isPng(cards.renderUnoTable(unoState)), true);
  cards.applyUnoPlay(db, match, unoState, 0, 0, 'blue');
  assert.equal(unoState.activeColor, 'blue');
  assert.equal(unoState.players[1].hand.length, 5);
  assert.equal(unoState.turn, 0);

  cards.applyUnoPlay(db, match, unoState, 0, 0, null);
  assert.equal(unoState.phase, 'done');
  assert.equal(unoState.winner, 'p1');
  assert.equal(economy.member(db, guildId, 'p1').coins, 75);

  seedCoins(db, 'bjhost', 1000);
  const bjLobby = {
    phase: 'lobby',
    baseBet: 100,
    shoe: [],
    dealer: [],
    players: [{ id: 'bjhost', name: 'Host', bet: 100, hand: [], status: 'playing', outcome: null, payout: 0 }],
    turn: 0,
  };
  db.prepare(`
    INSERT INTO card_tables(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES('bjc1',?, 'c1', 'msg1', 'blackjack', 'bjhost', 'lobby', ?, ?)
  `).run(guildId, JSON.stringify(bjLobby), Date.now());
  const bjReplies = [];
  await cards.component(
    { customId: 'zeta:cards:cancel:bjc1', guildId, user: { id: 'bjhost' }, update: async (p) => bjReplies.push(p), reply: async (p) => bjReplies.push(p) },
    { db },
  );
  assert.equal(economy.member(db, guildId, 'bjhost').coins, 1100);
  await cards.component(
    { customId: 'zeta:cards:bjdeal:bjc1', guildId, user: { id: 'bjhost' }, update: async (p) => bjReplies.push(p), reply: async (p) => bjReplies.push(p) },
    { db },
  );
  assert.equal(db.prepare('SELECT status FROM card_tables WHERE id=?').get('bjc1').status, 'done');

  const unoRaceState = {
    phase: 'playing',
    rev: 2,
    deck: [],
    discard: [{ id: 'd1', color: 'red', value: '5' }],
    activeColor: 'red',
    dir: 1,
    turn: 0,
    winner: null,
    lastEvent: null,
    players: [
      { id: 'u1', name: 'A', hand: [{ id: 'w1', color: 'wild', value: 'wild' }, { id: 'r9', color: 'red', value: '9' }] },
      { id: 'u2', name: 'B', hand: [{ id: 'b2', color: 'blue', value: '2' }] },
    ],
  };
  db.prepare(`
    INSERT INTO card_tables(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES('urace',?, 'c1', 'msgu', 'uno', 'u1', 'active', ?, ?)
  `).run(guildId, JSON.stringify(unoRaceState), Date.now());
  await assert.rejects(
    cards.component(
      { customId: 'zeta:cards:unocolor:urace:1:id:w1:blue', guildId, user: { id: 'u1' }, update: async () => {}, reply: async () => {} },
      { db },
    ),
    /hand changed/,
  );

  // Blackjack i.update failure after bjdeal falls back to reposting & updates message_id
  seedCoins(db, 'bjrep', economy.MAX);
  db.prepare('UPDATE engagement_members SET coins=? WHERE guild_id=? AND user_id=?').run(economy.MAX, guildId, 'bjrep');
  const bjRepLobby = {
    phase: 'lobby',
    baseBet: 1000,
    shoe: [],
    dealer: [],
    players: [{ id: 'bjrep', name: 'CapHost', bet: 1000, hand: [], status: 'playing', outcome: null, payout: 0 }],
    turn: 0,
  };
  db.prepare(`
    INSERT INTO card_tables(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES('bjrep1',?, 'c1', 'oldmsg', 'blackjack', 'bjrep', 'lobby', ?, ?)
  `).run(guildId, JSON.stringify(bjRepLobby), Date.now());
  const bjReposts = [];
  await cards.component(
    {
      customId: 'zeta:cards:bjdeal:bjrep1',
      guildId,
      user: { id: 'bjrep' },
      channel: { id: 'c1', send: async (p) => { bjReposts.push(p); return { id: 'newbjmsg' }; } },
      update: async () => { throw new Error('50013'); },
      reply: async () => {},
    },
    { db },
  );
  assert.equal(bjReposts.length, 1);
  assert.equal(db.prepare('SELECT message_id FROM card_tables WHERE id=?').get('bjrep1').message_id, 'newbjmsg');

  // Capped player Blackjack cancel refund preserves full principal in boardgame_claims
  db.prepare(`
    INSERT INTO card_tables(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES('bjcap',?, 'c1', 'mcap', 'blackjack', 'bjrep', 'lobby', ?, ?)
  `).run(guildId, JSON.stringify(bjRepLobby), Date.now());
  await cards.component(
    { customId: 'zeta:cards:cancel:bjcap', guildId, user: { id: 'bjrep' }, update: async () => {}, reply: async () => {} },
    { db },
  );
  assert.ok(db.prepare('SELECT amount FROM boardgame_claims WHERE guild_id=? AND user_id=?').get(guildId, 'bjrep').amount >= 1000);
});

test('Blackjack hides the hole card and reports actual soft and hard totals after stand', async (t) => {
  const db = makeDb(t, cards);
  const state = {
    phase: 'playing', turn: 0, dealer: [{ r: '10', s: '♦' }, { r: '7', s: '♣' }],
    players: [{ id: 'a', name: 'Alice', bet: 0, hand: [{ r: 'A', s: '♠' }, { r: '8', s: '♥' }], status: 'playing' }],
  };
  const alternate = structuredClone(state);
  alternate.dealer[1] = { r: 'A', s: '♥' };
  assert.ok(cards.renderBlackjackTable(state).equals(cards.renderBlackjackTable(alternate)));
  db.prepare("INSERT INTO card_tables VALUES('bj', ?, 'c', 'msg', 'blackjack', 'a', 'active', ?, 0)").run(guildId, JSON.stringify(state));
  let payload;
  await cards.component({
    guildId, user: { id: 'a' }, customId: 'zeta:cards:bjstand:bj', update: async (p) => { payload = p; },
  }, { db });
  assert.match(payload.content, /Dealer Hard 17\n.*WIN.*Soft 19/);
  assert.match(payload.files[0].description, /10♦ 7♣/);
  assert.equal(payload.components.length, 0);
});

test('Uno groups duplicates but binds each private play and color choice to the original card and turn', async (t) => {
  const db = makeDb(t, cards);
  const state = {
    phase: 'playing', dir: -1, turn: 0, rev: 9, activeColor: 'red', deck: [],
    discard: [{ color: 'red', value: '2' }],
    players: [
      { id: 'a', name: 'A', hand: [
        { id: 'r1', color: 'red', value: '9' }, { id: 'r2', color: 'red', value: '9' },
        { id: 'w1', color: 'wild', value: 'wild' }, { id: 'b1', color: 'blue', value: '1' },
      ] },
      ...['b', 'c', 'd', 'e', 'f'].map((id) => ({ id, name: id, hand: [{ color: 'yellow', value: '8' }] })),
    ],
  };
  db.prepare("INSERT INTO card_tables VALUES('uno', ?, 'c', 'msg', 'uno', 'a', 'active', ?, 0)").run(guildId, JSON.stringify(state));
  const replies = [];
  const published = [];
  const click = (id, action, values = []) => cards.component({
    guildId, user: { id }, customId: 'zeta:cards:' + action, values, isStringSelectMenu: () => !!values.length,
    reply: async (p) => replies.push(p), update: async (p) => replies.push(p),
    channel: { messages: { fetch: async () => ({ edit: async (p) => published.push(p) }) } },
  }, { db });
  await assert.rejects(click('guest', 'unohand:uno'), /Only players/);
  await click('b', 'unohand:uno');
  assert.equal(replies.at(-1).components.length, 0);
  assert.match(replies.at(-1).content, /Waiting for <@a>/);
  await click('a', 'unohand:uno');
  const hand = replies.at(-1);
  assert.equal(hand.flags, MessageFlags.Ephemeral);
  assert.match(hand.content, /9 ×2/);
  const menu = hand.components[0].toJSON().components[0];
  assert.equal(menu.custom_id, 'zeta:cards:unoplay:uno:9');
  assert.deepEqual(menu.options.map((o) => o.value), ['id:r1', 'id:w1']);
  assert.match(menu.placeholder, /RED or 2/);
  await click('a', 'unoplay:uno:9', ['id:w1']);
  const colors = replies.at(-1).components[0].toJSON().components;
  assert.deepEqual(colors.map((b) => b.emoji.name), ['🟥', '🟨', '🟩', '🟦']);
  assert.equal(colors[3].custom_id, 'zeta:cards:unocolor:uno:9:id:w1:blue');
  await click('a', 'unocolor:uno:9:id:w1:blue');
  const stored = JSON.parse(db.prepare("SELECT state FROM card_tables WHERE id='uno'").get().state);
  assert.deepEqual(stored.players[0].hand.map((card) => card.id), ['r1', 'r2', 'b1']);
  assert.equal(stored.rev, 10);
  assert.equal(stored.turn, 5);
  assert.equal(published.length, 1);
  assert.match(published[0].content, /<@f>.*\nMatch.*BLUE/);
  assert.doesNotMatch(published[0].content, /9 ×2/);
  assert.ok(isPng(published[0].files[0].attachment));
  await click('f', 'unohand:uno');
  assert.match(replies.at(-1).content, /No matching cards/);
  assert.equal(replies.at(-1).components[0].toJSON().components[0].custom_id, 'zeta:cards:unodraw:uno:10');
});

test('poker evaluator ranks all hand categories accurately and settles split and side pots', async (t) => {
  const c = (str) => {
    const suit = str.slice(-1);
    const r = str.slice(0, -1);
    const map = { J: 11, Q: 12, K: 13, A: 14 };
    return { v: map[r] || Number(r), s: suit };
  };
  const hand = (arr) => poker.evaluateHand(arr.map(c));

  const royal = hand(['A♠', 'K♠', 'Q♠', 'J♠', '10♠', '2♥', '3♦']);
  const wheel = hand(['A♠', '2♥', '3♦', '4♣', '5♠', 'K♥', '9♦']);
  const quads = hand(['9♠', '9♥', '9♦', '9♣', 'K♠', '2♥', '3♦']);
  const boat = hand(['K♠', 'K♥', 'K♦', 'Q♣', 'Q♠', '2♥', '3♦']);
  const flush = hand(['A♥', 'J♥', '8♥', '4♥', '2♥', 'K♠', '9♦']);
  const twoPair = hand(['A♠', 'A♥', 'K♦', 'K♣', '5♠', '2♥', '3♦']);

  assert.equal(royal.name, 'Royal Flush');
  assert.equal(wheel.name, 'Straight');
  assert.equal(wheel.rank[1], 5);
  assert.equal(quads.name, 'Four of a Kind');
  assert.equal(boat.name, 'Full House');
  assert.equal(flush.name, 'Flush');
  assert.equal(twoPair.name, 'Two Pair');
  assert.ok(poker.compareRanks(royal.rank, quads.rank) > 0);
  assert.ok(poker.compareRanks(quads.rank, boat.rank) > 0);
  assert.ok(poker.compareRanks(boat.rank, flush.rank) > 0);
  assert.ok(poker.compareRanks(flush.rank, wheel.rank) > 0);

  const community = ['2♣', '7♦', '9♠', 'J♥', 'K♣'].map(c);
  const players = [
    { id: 'short', chips: 0, committed: 100, inHand: true, folded: false, hole: ['K♠', 'K♥'].map(c) },
    { id: 'mid', chips: 0, committed: 300, inHand: true, folded: false, hole: ['J♠', 'J♦'].map(c) },
    { id: 'deep', chips: 0, committed: 300, inHand: true, folded: false, hole: ['A♠', '2♦'].map(c) },
  ];
  const pots = poker.settlePots(players, community, 0);
  assert.equal(pots.length, 2);
  assert.equal(players[0].chips, 300);
  assert.equal(players[1].chips, 400);
  assert.equal(players[2].chips, 0);

  const oddPlayers = [
    { id: 's0', chips: 0, committed: 50, inHand: true, folded: false, hole: ['A♠', 'K♦'].map(c) },
    { id: 's1', chips: 0, committed: 51, inHand: true, folded: false, hole: ['A♥', 'K♣'].map(c) },
  ];
  const oddBoard = ['2♣', '5♦', '8♠', '9♥', 'J♣'].map(c);
  poker.settlePots(oddPlayers, oddBoard, 0);
  assert.equal(oddPlayers[1].chips, 51);
  assert.equal(oddPlayers[0].chips, 50);

  const underRaiseState = {
    phase: 'playing',
    street: 'flop',
    sb: 50,
    dealer: 0,
    turn: 0,
    currentBet: 100,
    minRaise: 100,
    lastFullRaiseBet: 100,
    deck: [],
    community: oddBoard.slice(0, 3),
    players: [
      { id: 'a', chips: 500, streetBet: 100, committed: 100, inHand: true, folded: false, allIn: false, acted: true, lastActedBet: 100, hole: [] },
      { id: 'b', chips: 50, streetBet: 100, committed: 100, inHand: true, folded: false, allIn: false, acted: false, lastActedBet: -1, hole: [] },
    ],
  };
  underRaiseState.turn = 1;
  poker.applyPokerAction(underRaiseState, 1, 'allin');
  assert.equal(underRaiseState.currentBet, 150);
  assert.equal(underRaiseState.turn, 0);
  assert.throws(() => poker.applyPokerAction(underRaiseState, 0, 'raise', 250), /not reopened/);

  // TDA Rule 49: cumulative short all-ins reopen betting for A without inflating minRaise (230 + 100 = 330)
  const tdaState = {
    phase: 'playing',
    street: 'flop',
    sb: 50,
    dealer: 0,
    turn: 1,
    currentBet: 100,
    minRaise: 100,
    lastFullRaiseBet: 100,
    deck: [],
    community: oddBoard.slice(0, 3),
    players: [
      { id: 'A', chips: 900, streetBet: 100, committed: 100, inHand: true, folded: false, allIn: false, acted: true, lastActedBet: 100, hole: [] },
      { id: 'B', chips: 160, streetBet: 0, committed: 0, inHand: true, folded: false, allIn: false, acted: false, lastActedBet: -1, hole: [] },
      { id: 'C', chips: 900, streetBet: 0, committed: 0, inHand: true, folded: false, allIn: false, acted: false, lastActedBet: -1, hole: [] },
      { id: 'D', chips: 230, streetBet: 0, committed: 0, inHand: true, folded: false, allIn: false, acted: false, lastActedBet: -1, hole: [] },
      { id: 'E', chips: 900, streetBet: 0, committed: 0, inHand: true, folded: false, allIn: false, acted: false, lastActedBet: -1, hole: [] },
    ],
  };
  poker.applyPokerAction(tdaState, 1, 'allin');
  poker.applyPokerAction(tdaState, 2, 'call');
  poker.applyPokerAction(tdaState, 3, 'allin');
  poker.applyPokerAction(tdaState, 4, 'call');
  assert.equal(tdaState.currentBet, 230);
  assert.equal(tdaState.minRaise, 100);
  assert.equal(tdaState.turn, 0);
  poker.applyPokerAction(tdaState, 0, 'raise', 330);
  assert.equal(tdaState.currentBet, 330);

  // Stale host Close during active playing poker hand is rejected
  const pkDb = makeDb(t, poker);
  pkDb.prepare(`
    INSERT INTO poker_tables(id,guild_id,channel_id,message_id,host_id,status,state,updated_at)
    VALUES('pkplay',?, 'c1', 'mpk', 'h1', 'active', ?, ?)
  `).run(guildId, JSON.stringify({ phase: 'playing', buyin: 500, players: [{ id: 'h1', chips: 400, committed: 100 }, { id: 'p2', chips: 400, committed: 100 }] }), Date.now());
  await assert.rejects(
    poker.component(
      { customId: 'zeta:poker:close:pkplay', guildId, user: { id: 'h1' }, memberPermissions: { has: () => false }, update: async () => {}, reply: async () => {} },
      { db: pkDb },
    ),
    /Finish the current hand/,
  );

  assert.equal(
    isPng(
      poker.renderPokerTable({
        phase: 'playing',
        street: 'flop',
        dealer: 0,
        turn: 1,
        community: community.slice(0, 3),
        players: [
          { id: 'p1', name: 'Alice', chips: 900, streetBet: 50, committed: 100, inHand: true, folded: false, allIn: false, hole: [] },
          { id: 'p2', name: 'Bob', chips: 850, streetBet: 50, committed: 100, inHand: true, folded: false, allIn: false, hole: [] },
        ],
      }),
    ),
    true,
  );
});

test('poker keeps hole cards private until a contested showdown and explains a closed raise', async (t) => {
  const db = makeDb(t, poker);
  const state = {
    phase: 'playing', street: 'flop', sb: 50, handNumber: 7, dealer: 0, turn: 0, currentBet: 150, minRaise: 100,
    community: [{ v: 2, s: '♣' }, { v: 4, s: '♣' }, { v: 10, s: '♦' }],
    players: [
      { id: 'a', name: 'Ana', chips: 500, streetBet: 100, committed: 150, inHand: true, lastActedBet: 100, hole: [{ v: 14, s: '♠' }, { v: 14, s: '♥' }] },
      { id: 'b', name: 'Bob', chips: 0, streetBet: 150, committed: 200, inHand: true, allIn: true, hole: [{ v: 9, s: '♣' }, { v: 7, s: '♦' }] },
    ],
  };
  db.prepare("INSERT INTO poker_tables VALUES('hold', ?, 'c', 'msg', 'a', 'active', ?, 0)").run(guildId, JSON.stringify(state));
  let peek;
  const request = (id) => poker.component({
    customId: 'zeta:poker:peek:hold', guildId, user: { id }, reply: async (p) => { peek = p; },
  }, { db });
  await assert.rejects(request('guest'), /Only seated players/);
  await request('a');
  assert.equal(peek.flags, MessageFlags.Ephemeral);
  const card = peek.embeds[0].toJSON();
  assert.match(card.title, /A♠.*A♥/);
  assert.match(card.description, /One Pair.*A/);
  assert.match(card.fields.at(-1).value, /Call.*50.*did not reopen/);
  assert.doesNotMatch(JSON.stringify(card), /9♣|7♦/);

  let publicBoard;
  await poker.commands[0].execute({
    guildId, guild: { members: { me: {} } }, user: { id: 'a' },
    channel: { isSendable: () => true, permissionsFor: () => ({ has: () => true }), send: async (p) => { publicBoard = p; } },
    options: { getSubcommand: () => 'resume', getString: () => 'hold' }, reply: async () => {},
  }, { db });
  const buttons = publicBoard.components[0].toJSON().components;
  assert.ok(buttons.find((b) => b.custom_id === 'zeta:poker:raise:hold').disabled);
  assert.ok(buttons.find((b) => b.custom_id === 'zeta:poker:allin:hold').disabled);
  assert.doesNotMatch(publicBoard.content + publicBoard.files[0].description, /A♠|A♥|9♣|7♦/);
  const changed = structuredClone(state);
  changed.players[0].hole[0].v = 5;
  assert.ok(publicBoard.files[0].attachment.equals(poker.renderPokerTable(changed)));
  for (const table of [state, changed]) {
    table.phase = table.street = 'showdown';
    table.community.push({ v: 11, s: '♦' }, { v: 6, s: '♣' });
  }
  assert.ok(!poker.renderPokerTable(state).equals(poker.renderPokerTable(changed)));
  state.players[1].folded = changed.players[1].folded = true;
  assert.ok(poker.renderPokerTable(state).equals(poker.renderPokerTable(changed)));
});

function partyControls(db, kind, state) {
  db.prepare("INSERT INTO party_games VALUES('game', ?, 'c', 'msg', ?, 'a', 'active', ?, 0)").run(guildId, kind, JSON.stringify(state));
  const publicPosts = [];
  const privateReplies = [];
  const click = (id, action, value, day) => party.component({
    guildId, user: { id }, customId: `zeta:party:${action}:game${day ? ':' + day : ''}`,
    values: [value], isStringSelectMenu: () => value != null,
    channel: { messages: { fetch: async () => ({ edit: async (p) => publicPosts.push(p) }) } },
    reply: async (p) => privateReplies.push(p), update: async (p) => privateReplies.push(p),
  }, { db, config });
  return { click, publicPosts, privateReplies };
}

test('Mafia role cards are private, night results stay private and day ballots only show aggregate progress', async (t) => {
  const db = makeDb(t, party);
  const { click, publicPosts, privateReplies } = partyControls(db, 'mafia', {
    phase: 'night', day: 2, dayVotes: {},
    players: ['a', 'b', 'c', 'd', 'e'].map((id) => ({ id, name: id, alive: id !== 'e' })),
    roles: { a: 'mafia', b: 'doctor', c: 'detective', d: 'villager', e: 'villager' },
    night: { mafiaVotes: {}, doctorSave: null, detectiveChecked: null },
  });
  await click('c', 'role');
  const card = privateReplies.at(-1);
  assert.equal(card.flags, MessageFlags.Ephemeral);
  assert.match(card.embeds[0].data.title, /Detective.*Town/);
  assert.equal(card.components[0].toJSON().components[0].custom_id, 'zeta:party:nightact:game');
  await click('c', 'nightact', 'a');
  assert.match(privateReplies.at(-1).content, /MAFIA/);
  await click('c', 'role');
  assert.equal(privateReplies.at(-1).components.length, 0);
  await assert.rejects(click('c', 'nightact', 'b'), /already investigated/);
  await click('a', 'nightact', 'd');
  assert.equal(publicPosts.length, 0);
  await click('b', 'nightact', 'd');
  const day = publicPosts.at(-1).embeds[0].toJSON();
  assert.match(day.title, /Day 2/);
  assert.match(day.fields[0].name, /Alive · 4/);
  assert.match(day.fields[1].value, /<@e> · villager/);
  assert.doesNotMatch(JSON.stringify(day), /<@a> · mafia|Investigation/);
  await click('a', 'vote');
  assert.equal(privateReplies.at(-1).components[0].toJSON().components[0].custom_id, 'zeta:party:dayvote:game:2');
  await assert.rejects(click('b', 'dayvote', 'a', 1), /earlier day/);
  await assert.rejects(click('e', 'vote'), /Only living/);
  await click('a', 'dayvote', 'd', 2);
  await click('a', 'dayvote', 'skip', 2);
  assert.match(publicPosts.at(-1).embeds[0].data.fields.at(-1).value, /1\/4/);
  assert.deepEqual(publicPosts.at(-1).embeds[0].toJSON(), publicPosts.at(-2).embeds[0].toJSON());
  await click('b', 'dayvote', 'skip', 2);
  await click('c', 'dayvote', 'a', 2);
  await click('d', 'dayvote', 'a', 2);
  const night = publicPosts.at(-1).embeds[0].toJSON();
  assert.match(night.title, /Night 3/);
  assert.match(night.description, /no elimination.*\n\n.*My Role & Action/);
  assert.equal(night.fields.length, 2);
});

test('Spyfall cards, countdown and sorted suspect tally keep assignments private until a majority', async (t) => {
  const db = makeDb(t, party);
  const endsAt = Date.now() + 300000;
  const { click, publicPosts, privateReplies } = partyControls(db, 'spyfall', {
    phase: 'playing', endsAt, minutes: 5, spyId: 'b', location: 'Bank', accuseVotes: {},
    assignments: { a: 'Teller', b: 'SPY', c: 'Customer', d: 'Loan Officer' },
    players: ['a', 'b', 'c', 'd'].map((id) => ({ id, name: id })),
  });
  await click('a', 'card');
  assert.equal(privateReplies.at(-1).flags, MessageFlags.Ephemeral);
  assert.match(privateReplies.at(-1).embeds[0].data.title, /Teller · Bank/);
  await click('b', 'card');
  const spy = privateReplies.at(-1).embeds[0].toJSON();
  assert.match(spy.title, /Location unknown/);
  assert.match(spy.fields[0].value, /one guess/);
  assert.equal(spy.fields[1].value.split(' · ').length, party.SPYFALL_LOCATIONS.length);
  assert.equal(publicPosts.length, 0);
  await assert.rejects(click('a', 'spyguess'), /Only the Spy/);
  await click('b', 'accusepick', 'd');
  await click('a', 'accusepick', 'b');
  await click('c', 'accusepick', 'b');
  const board = publicPosts.at(-1).embeds[0].toJSON();
  assert.ok(board.description.includes(`<t:${Math.floor(endsAt / 1000)}:R>`));
  assert.match(board.fields[0].value, /<@b>.*2\/3.*\n<@d>.*1\/3/);
  assert.doesNotMatch(JSON.stringify(board), /Teller|Bank|Loan Officer/);
  await click('d', 'accusepick', 'b');
  const final = publicPosts.at(-1);
  assert.equal(final.components.length, 0);
  assert.match(final.embeds[0].data.title, /Town wins/);
  assert.equal(final.embeds[0].data.fields[1].value, 'Bank');
  assert.equal(economy.member(db, guildId, 'a').coins, 40);
  assert.equal(economy.member(db, guildId, 'b').coins, 0);
});

test('party games run Mafia night/day/win flow and Spyfall secret roles, guesses and timeout', async (t) => {
  const db = makeDb(t, party);
  const roles4 = party.assignMafiaRoles(['p1', 'p2', 'p3', 'p4']);
  assert.equal(Object.values(roles4).filter((r) => r === 'mafia').length, 1);
  assert.equal(Object.values(roles4).filter((r) => r === 'doctor').length, 1);
  assert.equal(Object.values(roles4).filter((r) => r === 'detective').length, 1);

  const roles9 = party.assignMafiaRoles(['1', '2', '3', '4', '5', '6', '7', '8', '9']);
  assert.equal(Object.values(roles9).filter((r) => r === 'mafia').length, 3);

  const mafiaMatch = { id: 'mf1', guild_id: guildId, status: 'active' };
  const mState = {
    phase: 'night',
    day: 1,
    players: [
      { id: 'p1', name: 'Maf', alive: true },
      { id: 'p2', name: 'Doc', alive: true },
      { id: 'p3', name: 'Det', alive: true },
      { id: 'p4', name: 'Vil', alive: true },
    ],
    roles: { p1: 'mafia', p2: 'doctor', p3: 'detective', p4: 'villager' },
    night: { mafiaVotes: { p1: 'p4' }, doctorSave: 'p4', detectiveChecked: 'p1' },
    dayVotes: {},
    lastEvent: null,
    winner: null,
  };
  party.resolveMafiaNight(db, mafiaMatch, mState);
  assert.equal(mState.phase, 'day');
  assert.equal(mState.players.every((p) => p.alive), true);
  assert.match(mState.lastEvent, /Doctor protected/);

  mState.dayVotes = { p1: 'p4', p2: 'p1', p3: 'p1', p4: 'p1' };
  party.resolveMafiaDay(db, mafiaMatch, mState);
  assert.equal(mState.phase, 'done');
  assert.equal(mState.winner, 'town');
  assert.equal(economy.member(db, guildId, 'p2').coins, 40);
  assert.equal(economy.member(db, guildId, 'p1').coins, 0);

  const spy = party.assignSpyfall(['s1', 's2', 's3', 's4']);
  assert.ok(party.SPYFALL_LOCATIONS.some(([loc]) => loc === spy.location));
  assert.equal(Object.values(spy.assignments).filter((r) => r === 'SPY').length, 1);

  const sfState = {
    phase: 'playing',
    minutes: 5,
    endsAt: 1000,
    players: ['s1', 's2', 's3'].map((id) => ({ id, name: id })),
    location: spy.location,
    spyId: 's1',
    assignments: { s1: 'SPY', s2: 'RoleA', s3: 'RoleB' },
    accuseVotes: {},
    lastEvent: null,
    winner: null,
  };
  db.prepare(`
    INSERT INTO party_games(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES('sf1',?, 'c1', null, 'spyfall', 's1', 'active', ?, 500)
  `).run(guildId, JSON.stringify(sfState));
  await party.tick(null, { db, config }, 2000);
  const doneRow = db.prepare('SELECT * FROM party_games WHERE id=?').get('sf1');
  assert.equal(doneRow.status, 'done');
  assert.equal(JSON.parse(doneRow.state).winner, 'spy');
  assert.equal(economy.member(db, guildId, 's1').coins, 40);

  const tieMatch = { id: 'mftie', guild_id: guildId, status: 'active' };
  const tieState = {
    phase: 'night',
    day: 1,
    players: [
      { id: 'm1', name: 'M1', alive: true },
      { id: 'm2', name: 'M2', alive: true },
      { id: 'v1', name: 'V1', alive: true },
      { id: 'v2', name: 'V2', alive: true },
      { id: 'v3', name: 'V3', alive: true },
    ],
    roles: { m1: 'mafia', m2: 'mafia', v1: 'doctor', v2: 'detective', v3: 'villager' },
    night: { mafiaVotes: { m1: 'v1', m2: 'v2' }, doctorSave: null, detectiveChecked: 'm1' },
    dayVotes: {},
    lastEvent: null,
    winner: null,
  };
  party.resolveMafiaNight(db, tieMatch, tieState);
  assert.equal(tieState.players.every((p) => p.alive), true);
  assert.match(tieState.lastEvent, /could not agree/);

  const expSf = { ...sfState, endsAt: Date.now() - 5000 };
  db.prepare(`
    INSERT INTO party_games(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES('sfexp',?, 'c1', null, 'spyfall', 's1', 'active', ?, 500)
  `).run(guildId, JSON.stringify(expSf));
  const expReplies = [];
  await party.component(
    {
      customId: 'zeta:party:accusepick:sfexp',
      guildId,
      user: { id: 's2' },
      isStringSelectMenu: () => true,
      values: ['s1'],
      reply: async (p) => expReplies.push(p),
      update: async (p) => expReplies.push(p),
    },
    { db, config },
  );
  assert.match(expReplies[0].content, /Time expired/);
  assert.equal(JSON.parse(db.prepare('SELECT state FROM party_games WHERE id=?').get('sfexp').state).winner, 'spy');
});

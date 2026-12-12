'use strict';

const { randomInt } = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits: P,
  SlashCommandBuilder,
} = require('discord.js');
const { fail } = require('./administration/common');
const economy = require('./engagement/store');
const music = require('./music');
const { parseTrackMetadata, evaluateGuess } = require('./music-quiz/fuzzy');

const DAILY_COIN_CAP = 250;
const sessions = new Map();

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS music_quiz_stats (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      games INTEGER NOT NULL DEFAULT 0,
      wins INTEGER NOT NULL DEFAULT 0,
      points INTEGER NOT NULL DEFAULT 0,
      guesses INTEGER NOT NULL DEFAULT 0,
      best_ms INTEGER,
      coins_earned INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS music_quiz_daily (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      day_key TEXT NOT NULL,
      coins INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, user_id, day_key)
    ) STRICT;
  `);
}

function isActive(guildId) {
  return sessions.has(guildId);
}

music.setQuizCheck(isActive);

function shuffle(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function utcDayKey(now = Date.now()) {
  return new Date(now).toISOString().slice(0, 10);
}

function recordResults(db, guildId, scores, bestMsByUser, guessCounts = new Map(), participants = new Set(), now = Date.now()) {
  const allUsers = new Set([...scores.keys(), ...participants]);
  const scoredEntries = [...scores.entries()].filter(([, pts]) => pts > 0).sort((a, b) => b[1] - a[1]);
  const topScore = scoredEntries[0]?.[1] || 0;
  const multiplayer = scoredEntries.length >= 2;
  const dayKey = utcDayKey(now);
  const payouts = [];

  economy.transaction(db, () => {
    for (const userId of allUsers) {
      const pts = scores.get(userId) || 0;
      const won = multiplayer && topScore > 0 && pts === topScore ? 1 : 0;
      const guesses = guessCounts.get(userId) || 0;
      const best = bestMsByUser.get(userId) ?? null;

      let actualReward = 0;
      if (multiplayer && pts > 0) {
        const desired = pts * 15 + (won ? 50 : 0);
        const dailyUsed =
          db.prepare('SELECT coins FROM music_quiz_daily WHERE guild_id=? AND user_id=? AND day_key=?').get(guildId, userId, dayKey)?.coins || 0;
        const dailyRoom = Math.max(0, DAILY_COIN_CAP - dailyUsed);
        db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
        const bal = economy.member(db, guildId, userId).coins;
        actualReward = Math.min(desired, dailyRoom, Math.max(0, economy.MAX - bal));
        if (actualReward > 0) {
          db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(
            actualReward,
            guildId,
            userId,
          );
          db.prepare(`
            INSERT INTO music_quiz_daily(guild_id,user_id,day_key,coins) VALUES(?,?,?,?)
            ON CONFLICT(guild_id,user_id,day_key) DO UPDATE SET coins=coins+excluded.coins
          `).run(guildId, userId, dayKey, actualReward);
        }
      }

      db.prepare(`
        INSERT INTO music_quiz_stats(guild_id,user_id,games,wins,points,guesses,best_ms,coins_earned)
        VALUES(?,?,1,?,?,?,?,?)
        ON CONFLICT(guild_id,user_id) DO UPDATE SET
          games=games+1,
          wins=wins+excluded.wins,
          points=points+excluded.points,
          guesses=guesses+excluded.guesses,
          best_ms=CASE
            WHEN music_quiz_stats.best_ms IS NULL THEN excluded.best_ms
            WHEN excluded.best_ms IS NULL THEN music_quiz_stats.best_ms
            ELSE MIN(music_quiz_stats.best_ms, excluded.best_ms)
          END,
          coins_earned=coins_earned+excluded.coins_earned
      `).run(guildId, userId, won, pts, guesses, best, actualReward);

      if (pts > 0) payouts.push({ userId, pts, won: Boolean(won), coins: actualReward });
    }
  });
  payouts.sort((a, b) => b.pts - a.pts);
  return { payouts, multiplayer };
}

function roundFooter(session) {
  const filled = Math.round((session.round / session.totalRounds) * 10);
  return { text: `Round ${session.round}/${session.totalRounds}   ${'━'.repeat(filled)}${'─'.repeat(10 - filled)}   ·   ${session.clipSeconds}s clips` };
}

function standings(entries, limit, details = () => '') {
  let place = 0;
  return entries.slice(0, limit).map((entry, index) => {
    // Equal scores share a place, just as they share the winner bonus.
    if (!index || entry.pts !== entries[index - 1].pts) place = index + 1;
    const mark = ['🥇', '🥈', '🥉'][place - 1] || `${place}.`;
    return `${mark} <@${entry.userId}>  **${entry.pts} ${entry.pts === 1 ? 'pt' : 'pts'}**${details(entry)}`;
  }).join('\n');
}

function roundControls(session) {
  return [
    new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`zeta:mquiz:skip:${session.id}:${session.round}`).setLabel('Skip clip').setStyle(ButtonStyle.Secondary),
      new ButtonBuilder().setCustomId(`zeta:mquiz:stop:${session.id}`).setLabel('End quiz').setStyle(ButtonStyle.Danger),
    ),
  ];
}

async function safeSend(channel, payload) {
  try {
    return await channel.send({ ...payload, allowedMentions: { parse: [] } });
  } catch {
    return null;
  }
}

function inQuizVoice(session, userId, member) {
  if (member?.voice?.channelId) return member.voice.channelId === session.voiceChannelId;
  if (session.voiceChannel?.members?.has) return session.voiceChannel.members.has(userId);
  return true;
}

function skipThreshold(session) {
  const members = session.voiceChannel?.members;
  if (members && typeof members.filter === 'function') {
    const humans = members.filter((m) => !m.user?.bot).size;
    if (humans > 0) return Math.floor(humans / 2) + 1;
  }
  return 2;
}

function activeSkipVoteCount(session) {
  const votes = session.current?.skipVotes;
  if (!votes) return 0;
  const members = session.voiceChannel?.members;
  if (members && typeof members.get === 'function') {
    let count = 0;
    for (const id of [...votes]) {
      const m = members.get(id);
      if (m && !m.user?.bot) count++;
      else votes.delete(id);
    }
    return count;
  }
  return votes.size;
}

async function finishQuiz(session, context, reason = 'Quiz complete!') {
  if (session.ended) return;
  session.ended = true;
  session.transitioning = false;
  if (session.timer) clearTimeout(session.timer);
  session.timer = null;
  if (sessions.get(session.guildId) === session) {
    sessions.delete(session.guildId);
  }

  try {
    const player = music.getManager(context)?.getPlayer(session.guildId);
    if (player) await player.stopPlaying?.(true, false).catch(() => {});
  } catch {}

  const { payouts, multiplayer } =
    session.scores.size || session.participants.size
      ? recordResults(context.db, session.guildId, session.scores, session.bestMs, session.guessCounts, session.participants)
      : { payouts: [], multiplayer: false };

  const summary = [];
  if (!payouts.length) summary.push('No points scored.');
  else {
    summary.push(standings(payouts, 10, (p) => {
      if (!multiplayer) return '';
      return p.coins ? `  ·  +${p.coins} coins` : '  ·  Coin limit reached';
    }));
    if (!multiplayer) summary.push('Two players must score to earn coins or a win.');
    if (payouts.length > 10) summary.push(`Top 10 of ${payouts.length} scorers`);
  }
  const embed = new EmbedBuilder()
    .setColor(context.config?.client?.color || '#5865F2')
    .setTitle(reason)
    .setDescription(summary.join('\n\n'))
    .setFooter(roundFooter(session));
  if (multiplayer) {
    const winners = payouts.filter((p) => p.won).length;
    embed.setAuthor({ name: winners === 1 ? 'Final standings' : `Final standings · ${winners} tied for first` });
  }

  await safeSend(session.channel, { embeds: [embed] });
}

async function playRound(session, context) {
  if (session.ended) return;
  if (session.round >= session.totalRounds) {
    return finishQuiz(session, context, 'Music Quiz finished!');
  }
  const liveBefore = music.getManager(context)?.getPlayer(session.guildId);
  if (!liveBefore || liveBefore !== session.player || liveBefore.connected === false) {
    return finishQuiz(session, context, 'Music Quiz ended (voice player disconnected).');
  }
  session.transitioning = true;
  const track = session.tracks[session.round];
  session.round += 1;
  const meta = parseTrackMetadata(track);

  const duration = Number(track?.info?.duration || 0);
  const clipMs = session.clipSeconds * 1000;
  let startPosition = 0;
  if (track?.info?.isSeekable && duration > clipMs * 2.2) {
    const minPos = Math.floor(duration * 0.15);
    const maxPos = Math.max(minPos + 1000, Math.floor(duration * 0.55));
    startPosition = randomInt(minPos, maxPos);
  }

  try {
    const player = session.player;
    await player.play({ clientTrack: track, position: startPosition, endTime: startPosition + clipMs, paused: false });
  } catch {
    const livePlayer = music.getManager(context)?.getPlayer(session.guildId);
    if (!livePlayer || livePlayer !== session.player || livePlayer.connected === false) {
      return finishQuiz(session, context, 'Music Quiz ended (voice player disconnected).');
    }
    await safeSend(session.channel, {
      content: `Skipped round ${session.round} because the audio clip failed to start.`,
    });
    return playRound(session, context);
  }

  const hasArtist = meta.artistCandidates.length > 0 && meta.displayArtist !== 'Unknown artist';
  const embed = new EmbedBuilder()
    .setColor(context.config?.client?.color || '#5865F2')
    .setTitle(`Music Quiz · Round ${session.round}/${session.totalRounds}`)
    .setDescription([
      `Listen in <#${session.voiceChannelId}>. Type ${hasArtist ? 'the title, artist or both' : 'the song title'} here or use \`/musicquiz guess\`.`,
      '',
      '**Title +2**  ·  **Fast +1** for a title in 8s or less' + (hasArtist ? '  ·  **Artist +1**' : ''),
      'First correct guess wins each part. Close spellings count.',
    ].join('\n'))
    .setFooter(roundFooter(session));

  await safeSend(session.channel, { embeds: [embed], components: roundControls(session) });
  if (session.ended) return;

  session.current = {
    round: session.round,
    track,
    meta,
    startedAt: Date.now(),
    titleSolvedBy: null,
    artistSolvedBy: null,
    skipVotes: new Set(),
    hasArtist,
  };
  session.transitioning = false;

  if (session.timer) clearTimeout(session.timer);
  const round = session.current;
  session.timer = setTimeout(() => {
    revealAndAdvance(session, context, 'Time’s up!', round).catch(() => {});
  }, clipMs + 1000);
  session.timer.unref?.();
}

async function revealAndAdvance(session, context, heading, round) {
  // A delayed acknowledgement or score message must never reveal the next clip.
  if (session.ended || session.transitioning || !session.current || session.current !== round) return;
  session.transitioning = true;
  if (session.timer) clearTimeout(session.timer);
  session.timer = null;
  const { meta, titleSolvedBy, artistSolvedBy, hasArtist } = round;
  session.current = null;
  const leaders = [...session.scores]
    .filter(([, pts]) => pts > 0)
    .sort((a, b) => b[1] - a[1])
    .map(([userId, pts]) => ({ userId, pts }));
  const embed = new EmbedBuilder()
    .setColor(context.config?.client?.color || '#5865F2')
    .setTitle(heading)
    .setDescription([
      `**${music.safeMarkdown(meta.displayTitle, 130)}**`,
      hasArtist ? music.safeMarkdown(meta.displayArtist, 100) : null,
      '',
      `Title · ${titleSolvedBy ? `<@${titleSolvedBy}>` : 'Unsolved'}`,
      hasArtist ? `Artist · ${artistSolvedBy ? `<@${artistSolvedBy}>` : 'Unsolved'}` : null,
    ].filter((line) => line !== null).join('\n'))
    .addFields({ name: 'Live top 3', value: standings(leaders, 3) || 'No points yet.' })
    .setFooter(roundFooter(session));
  await safeSend(session.channel, { embeds: [embed] });
  if (session.round >= session.totalRounds) {
    return finishQuiz(session, context, 'Music Quiz finished!');
  }
  await playRound(session, context);
}

async function submitGuess(session, userId, rawGuess, context, member = null, asyncAdvance = false) {
  if (!session || session.ended || session.transitioning || !session.current) return { hit: false };
  if (!inQuizVoice(session, userId, member)) return { hit: false, notInVoice: true };
  if (!session.participants) session.participants = new Set();
  if (!session.guessCounts) session.guessCounts = new Map();
  session.participants.add(userId);
  const round = session.current;
  const result = evaluateGuess(rawGuess, round.meta);
  let gained = 0;
  const parts = [];
  const elapsed = Math.max(0, Date.now() - round.startedAt);
  let usedClose = false;
  let alreadySolved = false;

  if (result.matchedTitle) {
    if (!round.titleSolvedBy) {
      round.titleSolvedBy = userId;
      const fastBonus = elapsed <= 8000 ? 1 : 0;
      gained += 2 + fastBonus;
      parts.push(fastBonus ? 'title (+3 fast!)' : 'title (+2)');
      if (result.titleQuality === 'close') usedClose = true;
    } else {
      alreadySolved = true;
    }
  }
  if (result.matchedArtist && round.hasArtist) {
    if (!round.artistSolvedBy) {
      round.artistSolvedBy = userId;
      gained += 1;
      parts.push('artist (+1)');
      if (result.artistQuality === 'close') usedClose = true;
    } else {
      alreadySolved = true;
    }
  }

  if (!gained) return { hit: false, alreadySolved };

  session.scores.set(userId, (session.scores.get(userId) || 0) + gained);
  session.guessCounts.set(userId, (session.guessCounts.get(userId) || 0) + 1);
  const prevBest = session.bestMs.get(userId);
  if (prevBest == null || elapsed < prevBest) session.bestMs.set(userId, elapsed);

  const bothSolved = Boolean(round.titleSolvedBy && (!round.hasArtist || round.artistSolvedBy));
  const note = usedClose ? ' *(close match accepted)*' : '';
  const remaining = bothSolved ? '' : round.titleSolvedBy ? ' · Artist still open' : ' · Title still open';
  const message = `<@${userId}> got the **${parts.join(' & ')}**!${note} · **${session.scores.get(userId)} pts**${remaining}`;

  if (bothSolved) {
    const advance = async () => {
      await safeSend(session.channel, { content: message });
      await revealAndAdvance(session, context, 'Round solved!', round);
    };
    if (asyncAdvance) {
      advance().catch(() => {});
    } else {
      await advance();
    }
  } else if (asyncAdvance) {
    safeSend(session.channel, { content: message }).catch(() => {});
  } else {
    await safeSend(session.channel, { content: message });
  }
  return { hit: true, gained, message, roundSolved: bothSolved };
}

const data = new SlashCommandBuilder()
  .setName('musicquiz')
  .setDescription('Play Guess the Song using a YouTube, Spotify, or Apple Music playlist')
  .setDMPermission(false)
  .addSubcommand((s) =>
    s
      .setName('start')
      .setDescription('Start a music quiz in your voice channel')
      .addStringOption((o) =>
        o
          .setName('playlist')
          .setDescription('YouTube, Spotify, or Apple Music playlist/album link (or search term)')
          .setRequired(true)
          .setMaxLength(300),
      )
      .addIntegerOption((o) =>
        o.setName('rounds').setDescription('Number of songs (3–20, default 8)').setMinValue(3).setMaxValue(20),
      )
      .addIntegerOption((o) =>
        o.setName('seconds').setDescription('Clip duration in seconds (10–45, default 20)').setMinValue(10).setMaxValue(45),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('guess')
      .setDescription('Submit a guess for the active music quiz round')
      .addStringOption((o) => o.setName('answer').setDescription('Song title or artist').setRequired(true).setMaxLength(160)),
  )
  .addSubcommand((s) => s.setName('skip').setDescription('Vote or force-skip the current quiz clip'))
  .addSubcommand((s) => s.setName('stop').setDescription('End the active music quiz'))
  .addSubcommand((s) => s.setName('leaderboard').setDescription('Show the server Music Quiz leaderboard'));

async function execute(i, c) {
  const sub = i.options.getSubcommand();
  if (sub === 'leaderboard') {
    const rows = c.db
      .prepare('SELECT * FROM music_quiz_stats WHERE guild_id=? ORDER BY points DESC, wins DESC, best_ms ASC LIMIT 10')
      .all(i.guildId);
    const embed = new EmbedBuilder()
      .setColor(c.config?.client?.color || '#5865F2')
      .setTitle('Music Quiz leaderboard')
      .setDescription(
        rows.length
          ? standings(rows.map((row) => ({ ...row, userId: row.user_id, pts: row.points })), 10,
              (row) => `  ·  ${row.wins} wins in ${row.games} games${row.best_ms != null ? `  ·  Best ${(row.best_ms / 1000).toFixed(1)}s` : ''}`)
          : 'No Music Quiz games finished yet. Start one with `/musicquiz start`.',
      );
    return i.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  if (sub === 'guess') {
    const session = sessions.get(i.guildId);
    if (!session || session.pending || session.channelId !== i.channelId) {
      fail('There is no active Music Quiz round in this channel.');
    }
    if (session.transitioning) fail('Next clip is loading — try again in a moment.');
    if (!session.current) fail('There is no active Music Quiz round in this channel.');
    const answer = i.options.getString('answer', true);
    const res = await submitGuess(session, i.user.id, answer, c, i.member, true);
    if (res.notInVoice) fail('Join the quiz voice channel to submit guesses.');
    const replyText = res.hit
      ? `Correct · +${res.gained} ${res.gained === 1 ? 'pt' : 'pts'}`
      : res.alreadySolved
        ? 'That part was already solved! Try guessing the remaining part.'
        : 'Not quite — try another title or artist.';
    return i.reply({ content: replyText, flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }

  if (sub === 'skip') {
    const session = sessions.get(i.guildId);
    if (!session || session.pending) fail('There is no active Music Quiz round.');
    if (session.transitioning) fail('Next clip is already loading.');
    if (!session.current) fail('There is no active Music Quiz round.');
    const isHost = i.user.id === session.hostId || i.memberPermissions?.has(P.ManageGuild);
    if (!isHost) {
      if (!inQuizVoice(session, i.user.id, i.member)) fail('Join the quiz voice channel to vote to skip.');
      session.current.skipVotes.add(i.user.id);
      const count = activeSkipVoteCount(session);
      const needed = skipThreshold(session);
      if (count < needed) {
        return i.reply({
          content: `Skip vote recorded (${count}/${needed}).`,
          flags: MessageFlags.Ephemeral,
        });
      }
    }
    const round = session.current;
    await i.reply({ content: 'Skipping clip…', flags: MessageFlags.Ephemeral });
    revealAndAdvance(session, c, 'Clip skipped.', round).catch(() => {});
    return;
  }

  if (sub === 'stop') {
    const session = sessions.get(i.guildId);
    if (!session || session.pending) fail('There is no active Music Quiz in this server.');
    if (i.user.id !== session.hostId && !i.memberPermissions?.has(P.ManageGuild)) {
      fail('Only the quiz host or a server manager can end the quiz.');
    }
    await i.reply({ content: 'Ending the Music Quiz…', flags: MessageFlags.Ephemeral });
    await finishQuiz(session, c, 'Music Quiz ended early.');
    return;
  }

  if (sessions.has(i.guildId)) fail('A Music Quiz is already starting or running in this server.');
  if (music.isLocked(i.guildId)) fail('A music request is currently loading. Try again in a moment.');
  const manager = music.getManager(c);
  if (!manager?.nodeManager.leastUsedNodes().length) {
    fail('The audio server is offline. Configure Lavalink to play Music Quiz.');
  }
  const voice = i.member?.voice?.channel;
  if (![ChannelType.GuildVoice, ChannelType.GuildStageVoice].includes(voice?.type)) {
    fail('Join a voice channel first.');
  }
  if (!voice.permissionsFor(i.guild.members.me)?.has([P.Connect, P.Speak])) {
    fail('Zetacord needs Connect and Speak in your voice channel.');
  }
  if (!i.channel?.isSendable?.()) fail('Run this command in a channel where Zetacord can post.');

  const existingPlayer = manager.getPlayer(i.guildId);
  if (existingPlayer?.voiceChannelId && existingPlayer.voiceChannelId !== voice.id) {
    fail('Join the voice channel where Zetacord is currently playing.');
  }
  if (existingPlayer && (existingPlayer.queue?.current || existingPlayer.queue?.tracks?.length)) {
    fail('Stop or clear the current music queue before starting a Music Quiz.');
  }

  const reservation = { pending: true, hostId: i.user.id };
  let activeRef = reservation;
  sessions.set(i.guildId, reservation);

  let player = existingPlayer;
  let createdPlayer = false;
  try {
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    const input = i.options.getString('playlist', true);
    const rounds = i.options.getInteger('rounds') ?? 8;
    const clipSeconds = i.options.getInteger('seconds') ?? 20;

    const node = manager.nodeManager.leastUsedNodes()[0];
    const requester = { id: i.user.id, username: i.user.username };
    const query = music.queryFor(input, c.config.integrations?.musicLibrary || {}, c.config.integrations?.musicSearch);
    const result = await music.resolveAudio((q, r) => node.search(q, r), query, requester, 'play', c.fetch);
    const pool = shuffle(result.tracks || []);
    if (pool.length < 2) fail('Choose a playlist, album, or search query with at least 2 tracks.');

    if (!player) {
      player = manager.createPlayer({
        guildId: i.guildId,
        voiceChannelId: voice.id,
        textChannelId: i.channelId,
        selfDeaf: true,
        volume: 65,
      });
      createdPlayer = true;
    }
    if (!player.connected) await player.connect();
    if (voice.type === ChannelType.GuildStageVoice) {
      await i.guild.members.me?.voice?.setSuppressed?.(false).catch(() => {});
    }
    await player.setRepeatMode?.('off').catch(() => {});
    await player.filterManager?.resetFilters?.().catch(() => {});
    await player.setVolume?.(65).catch(() => {});

    const session = {
      id: `${Date.now().toString(36)}-${randomInt(1000, 9999)}`,
      guildId: i.guildId,
      channelId: i.channelId,
      channel: i.channel,
      voiceChannelId: voice.id,
      voiceChannel: voice,
      hostId: i.user.id,
      player,
      playlistName: result.playlist?.name || input.slice(0, 60),
      tracks: pool.slice(0, Math.min(rounds, pool.length)),
      totalRounds: Math.min(rounds, pool.length),
      clipSeconds,
      round: 0,
      current: null,
      transitioning: false,
      scores: new Map(),
      guessCounts: new Map(),
      participants: new Set([i.user.id]),
      bestMs: new Map(),
      timer: null,
      ended: false,
    };
    activeRef = session;
    sessions.set(i.guildId, session);
    await i.editReply({
      content: `Starting a **${session.totalRounds}-round Music Quiz** from **${music.safeMarkdown(session.playlistName, 80)}** (${clipSeconds}s clips).` +
        (pool.length < rounds ? ` Only ${pool.length} tracks loaded. Try a longer public playlist for more rounds.` : ''),
      allowedMentions: { parse: [] },
    });
    await playRound(session, c);
  } catch (error) {
    if (sessions.get(i.guildId) === activeRef) {
      if (activeRef.timer) clearTimeout(activeRef.timer);
      activeRef.ended = true;
      sessions.delete(i.guildId);
    }
    if (createdPlayer && player) await player.destroy('Quiz startup failed').catch(() => {});
    throw error;
  }
}

async function message(m, c) {
  const session = sessions.get(m.guildId);
  if (!session || session.pending || session.ended || session.transitioning || !session.current || m.channelId !== session.channelId) return;
  const text = m.content?.trim();
  if (!text || text.startsWith(c.config?.client?.prefix || '!')) return;
  await submitGuess(session, m.author.id, text, c, m.member, false);
}

async function component(i, c) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:mquiz:')) return false;
  if (!i.isButton?.()) return false;
  const [, , action, sessionId, roundStr] = i.customId.split(':');
  const session = sessions.get(i.guildId);
  if (!session || session.pending || session.id !== sessionId) {
    await i.reply({ content: 'This Music Quiz has already ended.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const isHost = i.user.id === session.hostId || i.memberPermissions?.has(P.ManageGuild);
  if (action === 'stop') {
    if (!isHost) {
      await i.reply({ content: 'Only the host or a server manager can stop the quiz.', flags: MessageFlags.Ephemeral });
      return true;
    }
    await i.reply({ content: 'Ending Music Quiz…', flags: MessageFlags.Ephemeral });
    await finishQuiz(session, c, 'Music Quiz ended early.');
    return true;
  }
  if (action === 'skip') {
    if (session.transitioning || !session.current) {
      await i.reply({ content: 'Next clip is loading…', flags: MessageFlags.Ephemeral });
      return true;
    }
    if (roundStr && Number(roundStr) !== session.current.round) {
      await i.reply({ content: 'This button is from an earlier round.', flags: MessageFlags.Ephemeral });
      return true;
    }
    if (!isHost) {
      if (!inQuizVoice(session, i.user.id, i.member)) {
        await i.reply({ content: 'Join the quiz voice channel to vote to skip.', flags: MessageFlags.Ephemeral });
        return true;
      }
      session.current.skipVotes.add(i.user.id);
      const count = activeSkipVoteCount(session);
      const needed = skipThreshold(session);
      if (count < needed) {
        await i.reply({
          content: `Skip vote recorded (${count}/${needed}).`,
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
    }
    const round = session.current;
    await i.reply({ content: 'Skipping clip…', flags: MessageFlags.Ephemeral });
    revealAndAdvance(session, c, 'Clip skipped.', round).catch(() => {});
    return true;
  }
  await i.reply({ content: 'Unknown Music Quiz control.', flags: MessageFlags.Ephemeral });
  return true;
}

function stopAll() {
  for (const session of sessions.values()) {
    session.ended = true;
    if (session.timer) clearTimeout(session.timer);
  }
  sessions.clear();
}

module.exports = {
  init,
  ready: () => ({ stop: stopAll }),
  isActive,
  message,
  component,
  commands: [{ data, execute }],
  sessions,
  submitGuess,
  recordResults,
  stopAll,
  parseTrackMetadata,
  evaluateGuess,
};

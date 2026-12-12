'use strict';

const { statement } = require('../sql');
const { randomBytes, randomInt } = require('node:crypto');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
  MessageFlags,
  PermissionFlagsBits: P,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} = require('discord.js');
const { fail } = require('../administration/common');
const economy = require('../engagement/store');

const SPYFALL_LOCATIONS = [
  ['Airplane', ['Pilot', 'Co-Pilot', 'Flight Attendant', 'First-Class Passenger', 'Air Marshal', 'Economy Passenger']],
  ['Bank', ['Branch Manager', 'Teller', 'Security Guard', 'Armored Car Driver', 'Loan Officer', 'Customer']],
  ['Beach', ['Lifeguard', 'Surfer', 'Ice Cream Vendor', 'Photographer', 'Sunbather', 'Beach Waiter']],
  ['Casino', ['Dealer', 'Pit Boss', 'High Roller', 'Bartender', 'Security Guard', 'Card Counter']],
  ['Circus', ['Ringmaster', 'Acrobat', 'Clown', 'Juggler', 'Magician', 'Animal Trainer']],
  ['Cruise Ship', ['Captain', 'Bartender', 'Musician', 'Tour Guide', 'Cabin Steward', 'Vacationer']],
  ['Embassy', ['Ambassador', 'Diplomat', 'Translator', 'Bodyguard', 'Visa Officer', 'Journalist']],
  ['Hospital', ['Surgeon', 'Nurse', 'Paramedic', 'Anesthesiologist', 'Intern', 'Patient']],
  ['Hotel', ['Concierge', 'Bellhop', 'Receptionist', 'Housekeeper', 'Manager', 'VIP Guest']],
  ['Movie Studio', ['Director', 'Lead Actor', 'Stunt Double', 'Camera Operator', 'Makeup Artist', 'Producer']],
  ['Museum', ['Curator', 'Tour Guide', 'Art Restorer', 'Security Guard', 'Collector', 'Student']],
  ['Pirate Ship', ['Captain', 'Quartermaster', 'Navigator', 'Cannoneer', 'Cook', 'Lookout']],
  ['Police Station', ['Chief', 'Detective', 'Patrol Officer', 'Forensics Analyst', 'Dispatcher', 'Lawyer']],
  ['Restaurant', ['Head Chef', 'Sous Chef', 'Waiter', 'Host', 'Food Critic', 'Dishwasher']],
  ['School', ['Principal', 'Teacher', 'Librarian', 'Coach', 'Janitor', 'Student']],
  ['Ski Resort', ['Ski Instructor', 'Lift Operator', 'Ski Patrol', 'Lodge Bartender', 'Snowboarder', 'Tourist']],
  ['Space Station', ['Commander', 'Flight Engineer', 'Botanist', 'Pilot', 'Space Tourist', 'Scientist']],
  ['Submarine', ['Captain', 'Sonar Operator', 'Navigator', 'Chief Engineer', 'Radio Officer', 'Cook']],
  ['Supermarket', ['Store Manager', 'Cashier', 'Butcher', 'Baker', 'Stocker', 'Shopper']],
  ['Theater', ['Director', 'Lead Performer', 'Stagehand', 'Ticket Taker', 'Lighting Tech', 'Audience Member']],
  ['Train', ['Conductor', 'Engineer', 'Dining Car Server', 'Ticket Inspector', 'Luggage Porter', 'Commuter']],
  ['University', ['Dean', 'Professor', 'Graduate Student', 'Lab Assistant', 'Registrar', 'Freshman']],
  ['Zoo', ['Zookeeper', 'Veterinarian', 'Tour Guide', 'Ticket Seller', 'Photographer', 'Visitor']],
  ['Concert Hall', ['Conductor', 'Violinist', 'Sound Engineer', 'Usher', 'Stage Manager', 'Music Fan']],
];

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS party_games (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      kind TEXT NOT NULL,
      host_id TEXT NOT NULL,
      status TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS party_live_matches ON party_games(id) WHERE kind='spyfall' AND status='active';
    CREATE TABLE IF NOT EXISTS boardgame_claims (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, user_id)
    ) STRICT;
  `);
}

function shuffle(list) {
  const arr = [...list];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function rewardUsers(db, guildId, userIds, amount = 40) {
  if (!userIds.length || !amount) return;
  for (const uid of userIds) {
    db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, uid);
    const bal = economy.member(db, guildId, uid).coins;
    const gain = Math.min(amount, Math.max(0, economy.MAX - bal));
    const held = amount - gain;
    if (gain > 0) {
      db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(gain, guildId, uid);
    }
    if (held > 0) {
      db.prepare(`
        INSERT INTO boardgame_claims(guild_id,user_id,amount) VALUES(?,?,?)
        ON CONFLICT(guild_id,user_id) DO UPDATE SET amount=amount+excluded.amount
      `).run(guildId, uid, held);
    }
  }
}

function assignMafiaRoles(playerIds) {
  const count = playerIds.length;
  const mafiaCount = count >= 9 ? 3 : count >= 6 ? 2 : 1;
  const deck = [];
  for (let i = 0; i < mafiaCount; i++) deck.push('mafia');
  deck.push('doctor', 'detective');
  while (deck.length < count) deck.push('villager');
  const shuffled = shuffle(deck);
  const roles = {};
  playerIds.forEach((id, idx) => {
    roles[id] = shuffled[idx];
  });
  return roles;
}

function checkMafiaWinner(state) {
  const alive = state.players.filter((p) => p.alive);
  const mafia = alive.filter((p) => state.roles[p.id] === 'mafia');
  const town = alive.filter((p) => state.roles[p.id] !== 'mafia');
  if (mafia.length === 0) return 'town';
  if (mafia.length >= town.length) return 'mafia';
  return null;
}

function nightReady(state) {
  const alive = state.players.filter((p) => p.alive);
  const aliveMafia = alive.filter((p) => state.roles[p.id] === 'mafia');
  const aliveDoc = alive.find((p) => state.roles[p.id] === 'doctor');
  const aliveDet = alive.find((p) => state.roles[p.id] === 'detective');

  const mafiaDone = aliveMafia.every((p) => Boolean(state.night.mafiaVotes[p.id]));
  const docDone = !aliveDoc || Boolean(state.night.doctorSave);
  const detDone = !aliveDet || Boolean(state.night.detectiveChecked);
  return mafiaDone && docDone && detDone;
}

function resolveMafiaNight(db, match, state) {
  const tally = new Map();
  for (const target of Object.values(state.night.mafiaVotes)) {
    tally.set(target, (tally.get(target) || 0) + 1);
  }
  let chosen = null;
  let max = 0;
  let tied = false;
  for (const [id, votes] of tally.entries()) {
    if (votes > max) {
      max = votes;
      chosen = id;
      tied = false;
    } else if (votes === max && votes > 0) {
      tied = true;
    }
  }
  let summary;
  if (!chosen || tied) {
    summary = tied
      ? `Dawn of Day ${state.day} — the Mafia could not agree on a target! Nobody was eliminated.`
      : `Dawn of Day ${state.day} — the night was quiet and nobody was eliminated.`;
  } else if (chosen === state.night.doctorSave) {
    summary = `Dawn of Day ${state.day} — the Doctor protected the target! Nobody was eliminated.`;
  } else {
    const victim = state.players.find((p) => p.id === chosen);
    if (victim) victim.alive = false;
    summary = `Dawn of Day ${state.day} — <@${chosen}> was eliminated overnight (**${state.roles[chosen]}**).`;
  }

  state.lastEvent = summary;
  const winner = checkMafiaWinner(state);
  if (winner) {
    state.phase = 'done';
    state.winner = winner;
    match.status = 'done';
    const winners = state.players
      .filter((p) => (winner === 'mafia' ? state.roles[p.id] === 'mafia' : state.roles[p.id] !== 'mafia'))
      .map((p) => p.id);
    rewardUsers(db, match.guild_id, winners, 40);
    return;
  }

  state.phase = 'day';
  state.dayVotes = {};
}

function resolveMafiaDay(db, match, state) {
  const tally = new Map();
  for (const target of Object.values(state.dayVotes)) {
    tally.set(target, (tally.get(target) || 0) + 1);
  }
  let topId = null;
  let topVotes = 0;
  let tied = false;
  for (const [id, count] of tally.entries()) {
    if (count > topVotes) {
      topVotes = count;
      topId = id;
      tied = false;
    } else if (count === topVotes && count > 0) {
      tied = true;
    }
  }

  if (!topId || tied || topId === 'skip') {
    state.lastEvent = `Day ${state.day} vote ended with no elimination.`;
  } else {
    const victim = state.players.find((p) => p.id === topId);
    if (victim) victim.alive = false;
    state.lastEvent = `Day ${state.day} vote eliminated <@${topId}> (**${state.roles[topId]}**).`;
  }

  const winner = checkMafiaWinner(state);
  if (winner) {
    state.phase = 'done';
    state.winner = winner;
    match.status = 'done';
    const winners = state.players
      .filter((p) => (winner === 'mafia' ? state.roles[p.id] === 'mafia' : state.roles[p.id] !== 'mafia'))
      .map((p) => p.id);
    rewardUsers(db, match.guild_id, winners, 40);
    return;
  }

  state.day += 1;
  state.phase = 'night';
  state.night = { mafiaVotes: {}, doctorSave: null, detectiveChecked: null };
}

function assignSpyfall(playerIds) {
  const [location, roles] = SPYFALL_LOCATIONS[randomInt(SPYFALL_LOCATIONS.length)];
  const spyId = playerIds[randomInt(playerIds.length)];
  const pool = shuffle(roles);
  const assignments = {};
  let idx = 0;
  for (const id of playerIds) {
    assignments[id] = id === spyId ? 'SPY' : pool[idx++ % pool.length];
  }
  return { location, spyId, assignments };
}

function progress(count, total) {
  return `${'▰'.repeat(Math.min(count, total))}${'▱'.repeat(Math.max(0, total - count))}  **${count}/${total}**`;
}

function partyLobby(match, state, color) {
  const mafia = match.kind === 'mafia';
  const min = mafia ? 4 : 3;
  const max = mafia ? 12 : 10;
  const count = state.players.length;
  const needed = min - count;
  const roster = state.players.map((p) => `<@${p.id}>${p.id === match.host_id ? ' · Host' : ''}`).join('\n');
  const embed = new EmbedBuilder()
    .setColor(color)
    .setTitle(mafia ? 'Mafia / Werewolf · Lobby' : `Spyfall · ${state.minutes}-minute round`)
    .setDescription(mafia
      ? 'At night, use your role in private. By day, discuss who belongs to the Mafia and vote.'
      : 'One player is the spy. Take turns asking questions to find them without naming the location.')
    .addFields({ name: `Players · ${count}/${max}`, value: roster })
    .setFooter({ text: needed > 0 ? `Waiting for ${needed} more ${needed === 1 ? 'player' : 'players'}` : 'The host can start now' });
  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:party:join:${match.id}`).setLabel('Join').setStyle(ButtonStyle.Primary).setDisabled(count >= max),
        new ButtonBuilder().setCustomId(`zeta:party:leave:${match.id}`).setLabel('Leave').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`zeta:party:start:${match.id}`).setLabel('Start game').setStyle(ButtonStyle.Success).setDisabled(count < min),
        new ButtonBuilder().setCustomId(`zeta:party:cancel:${match.id}`).setLabel('Cancel').setStyle(ButtonStyle.Danger),
      ),
    ],
    allowedMentions: { parse: [] },
  };
}

function mafiaPayload(match, state, color = '#5865F2') {
  if (state.phase === 'lobby') return partyLobby(match, state, color);
  const embed = new EmbedBuilder();
  const alive = state.players.filter((p) => p.alive);
  const eliminated = state.players.filter((p) => !p.alive);
  if (state.phase === 'done') {
    const reveal = state.players.map((p) => `<@${p.id}> · **${state.roles[p.id]}**${p.alive ? '' : ' · Eliminated'}`).join('\n');
    embed
      .setColor(state.winner === 'town' ? 0x36ba94 : 0xd66b78)
      .setTitle(`Mafia · ${state.winner === 'town' ? 'Town wins' : 'Mafia wins'}`)
      .setDescription(state.lastEvent || 'Game complete.')
      .addFields({ name: 'Roles', value: reveal })
      .setFooter({ text: 'Winning team · 40 coins each' });
    return { embeds: [embed], components: [], allowedMentions: { parse: [] } };
  }

  const night = state.phase === 'night';
  embed
    .setColor(night ? 0x786fdb : 0xe5aa46)
    .setTitle(`${night ? '🌙' : '☀️'}  Mafia · ${night ? 'Night' : 'Day'} ${state.day}`)
    .setDescription([
      state.lastEvent,
      night
        ? 'Open **My Role & Action**. Mafia, Doctor and Detective choose privately. Villagers wait for dawn.'
        : 'Discuss suspects, then **Cast Vote**. A tie or a winning Skip vote spares everyone.',
    ].filter(Boolean).join('\n\n'))
    .addFields(
      { name: `Alive · ${alive.length}`, value: alive.map((p) => `<@${p.id}>`).join(' · ') || 'None', inline: true },
      { name: `Eliminated · ${eliminated.length}`, value: eliminated.map((p) => `<@${p.id}> · ${state.roles[p.id]}`).join('\n') || 'None', inline: true },
    );
  if (!night) {
    embed.addFields({ name: 'Private ballots', value: progress(Object.keys(state.dayVotes).length, alive.length) });
  }
  embed.setFooter({ text: night
    ? 'Day begins when all night actions are in or the host advances'
    : 'Change your vote until all ballots are in or the host advances' });

  const btns = [
    new ButtonBuilder().setCustomId(`zeta:party:role:${match.id}`).setLabel('My Role & Action').setStyle(ButtonStyle.Primary),
  ];
  if (state.phase === 'day') {
    btns.push(new ButtonBuilder().setCustomId(`zeta:party:vote:${match.id}`).setLabel('Cast Vote').setStyle(ButtonStyle.Success));
  }
  btns.push(
    new ButtonBuilder().setCustomId(`zeta:party:advance:${match.id}`).setLabel(night ? 'End night (host)' : 'End voting (host)').setStyle(ButtonStyle.Secondary),
    new ButtonBuilder().setCustomId(`zeta:party:cancel:${match.id}`).setLabel('End Game').setStyle(ButtonStyle.Danger),
  );
  return {
    embeds: [embed],
    components: [new ActionRowBuilder().addComponents(...btns)],
    allowedMentions: { parse: [] },
  };
}

function spyfallPayload(match, state, color = '#5865F2') {
  if (state.phase === 'lobby') return partyLobby(match, state, color);
  const embed = new EmbedBuilder().setColor(color);
  if (state.phase === 'done') {
    embed
      .setTitle(`Spyfall · ${state.winner === 'spy' ? 'Spy wins' : 'Town wins'}`)
      .setDescription(state.lastEvent || 'Round complete.')
      .addFields(
        { name: 'Spy', value: `<@${state.spyId}>`, inline: true },
        { name: 'Location', value: state.location, inline: true },
      )
      .setFooter({ text: 'Winning side · 40 coins each' });
    return { embeds: [embed], components: [], allowedMentions: { parse: [] } };
  }

  const counts = new Map();
  for (const suspect of Object.values(state.accuseVotes || {})) counts.set(suspect, (counts.get(suspect) || 0) + 1);
  const majority = Math.floor(state.players.length / 2) + 1;
  const suspects = [...counts].sort((a, b) => b[1] - a[1])
    .map(([id, n]) => `<@${id}>  ${progress(n, majority)}`).join('\n');
  embed
    .setTitle('Spyfall · Question round')
    .setDescription([
      `**Ends <t:${Math.floor(state.endsAt / 1000)}:R>** · The spy wins if time runs out.`,
      'Open **My Secret Card**, then ask another player a question about the location. Keep its name secret.',
    ].join('\n\n'))
    .addFields(
      { name: `Suspects · ${majority} votes decide the round`, value: suspects || 'No accusations yet.' },
      { name: `Players · ${state.players.length}`, value: state.players.map((p) => `<@${p.id}>`).join(' · ') },
    )
    .setFooter({ text: 'Change your vote until a majority agrees · A wrong accusation gives the spy the win' });

  return {
    embeds: [embed],
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:party:card:${match.id}`).setLabel('My Secret Card').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`zeta:party:accuse:${match.id}`).setLabel('Accuse Player').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`zeta:party:spyguess:${match.id}`).setLabel('Guess location (spy)').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`zeta:party:cancel:${match.id}`).setLabel('End Game').setStyle(ButtonStyle.Danger),
      ),
    ],
    allowedMentions: { parse: [] },
  };
}

const data = new SlashCommandBuilder()
  .setName('party')
  .setDescription('Play Mafia / Werewolf or Spyfall with private roles')
  .setDMPermission(false)
  .addSubcommand((s) => s.setName('mafia').setDescription('Open a Mafia / Werewolf lobby (4–12 players)'))
  .addSubcommand((s) =>
    s
      .setName('spyfall')
      .setDescription('Open a Spyfall lobby (3–10 players)')
      .addIntegerOption((o) =>
        o.setName('minutes').setDescription('Round timer in minutes (3–15, default 8)').setMinValue(3).setMaxValue(15),
      ),
  );

async function openParty(i, db, config, kind, minutes = 8) {
  const canSend =
    i.channel?.isSendable?.() &&
    i.channel.permissionsFor?.(i.member)?.has([P.ViewChannel, P.SendMessages]) &&
    i.channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.EmbedLinks]);
  if (!canSend) fail('You and Zetacord need permission to post embeds in this channel.');

  const id = randomBytes(6).toString('hex');
  const hostName = i.member?.displayName || i.user.username;
  const state =
    kind === 'mafia'
      ? {
          phase: 'lobby',
          day: 1,
          players: [{ id: i.user.id, name: hostName, alive: true }],
          roles: {},
          night: { mafiaVotes: {}, doctorSave: null, detectiveChecked: null },
          dayVotes: {},
          lastEvent: null,
          winner: null,
        }
      : {
          phase: 'lobby',
          minutes,
          endsAt: 0,
          players: [{ id: i.user.id, name: hostName }],
          location: null,
          spyId: null,
          assignments: {},
          accuseVotes: {},
          lastEvent: null,
          winner: null,
        };

  db.prepare(`
    INSERT INTO party_games(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?)
  `).run(id, i.guildId, i.channelId, null, kind, i.user.id, 'lobby', JSON.stringify(state), Date.now());

  const match = { id, guild_id: i.guildId, channel_id: i.channelId, kind, host_id: i.user.id, status: 'lobby' };
  const payload = kind === 'mafia' ? mafiaPayload(match, state, config?.client?.color) : spyfallPayload(match, state, config?.client?.color);
  let sent;
  try {
    sent = await i.channel.send(payload);
  } catch (error) {
    db.prepare('DELETE FROM party_games WHERE id=?').run(id);
    throw error;
  }
  db.prepare('UPDATE party_games SET message_id=? WHERE id=?').run(sent.id, id);
  return i.reply({
    content: `${kind === 'mafia' ? 'Mafia' : 'Spyfall'} lobby opened in <#${i.channelId}>.`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function execute(i, { db, config }) {
  const sub = i.options.getSubcommand();
  return openParty(i, db, config, sub, i.options.getInteger('minutes') ?? 8);
}

async function editPublicParty(i, db, match, payload) {
  if (match.message_id && i.channel?.messages?.fetch) {
    try {
      const msg = await i.channel.messages.fetch(match.message_id);
      await msg.edit(payload);
      return true;
    } catch {}
  }
  if (i.channel?.send) {
    try {
      const reposted = await i.channel.send(payload);
      if (reposted?.id) {
        db.prepare('UPDATE party_games SET channel_id=?, message_id=? WHERE id=?').run(
          i.channel.id || match.channel_id,
          reposted.id,
          match.id,
        );
      }
      return true;
    } catch {}
  }
  return false;
}

async function deliverPublicParty(i, db, match, payload) {
  try {
    await i.update(payload);
    return true;
  } catch {
    const recovered = await editPublicParty(i, db, match, payload);
    await i.reply
      ?.({
        content: recovered
          ? 'Action saved and the party board was refreshed.'
          : 'Action saved, but the party board message could not be updated.',
        flags: MessageFlags.Ephemeral,
      })
      .catch(() => {});
    return recovered;
  }
}

function expireSpyfallIfDue(db, gameId, nowMs) {
  return economy.transaction(db, () => {
    const match = db.prepare('SELECT * FROM party_games WHERE id=?').get(gameId);
    if (!match || match.kind !== 'spyfall' || match.status !== 'active') return null;
    const state = JSON.parse(match.state);
    if (state.phase !== 'playing' || !state.endsAt || nowMs < state.endsAt) return null;
    state.phase = 'done';
    state.winner = 'spy';
    state.lastEvent = 'Time expired before the Spy was caught!';
    const updated = db
      .prepare("UPDATE party_games SET status='done', state=?, updated_at=? WHERE id=? AND status='active'")
      .run(JSON.stringify(state), nowMs, match.id);
    if (updated.changes !== 1) return null;
    rewardUsers(db, match.guild_id, [state.spyId], 40);
    match.status = 'done';
    return { match, state };
  });
}

async function component(i, { db, config }) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:party:')) return false;
  const [, , action, gameId, extra] = i.customId.split(':');
  const match = db.prepare('SELECT * FROM party_games WHERE id=? AND guild_id=?').get(gameId, i.guildId);
  if (!match) {
    await i.reply({ content: 'This party game no longer exists.', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (match.status === 'done') {
    await i.reply({ content: 'This party game has already ended.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const state = JSON.parse(match.state);
  const isHost = i.user.id === match.host_id || i.memberPermissions?.has(P.ManageGuild);
  const color = config?.client?.color || '#5865F2';
  const render = () => (match.kind === 'mafia' ? mafiaPayload(match, state, color) : spyfallPayload(match, state, color));

  if (action === 'cancel') {
    if (!isHost) fail('Only the host or a server manager can end this game.');
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status, state FROM party_games WHERE id=?').get(match.id);
      if (!fresh || fresh.status === 'done') fail('This party game has already ended.');
      const curState = JSON.parse(fresh.state);
      curState.phase = 'done';
      const updated = db
        .prepare("UPDATE party_games SET status='done', state=?, updated_at=? WHERE id=? AND status<>'done'")
        .run(JSON.stringify(curState), Date.now(), match.id);
      if (updated.changes !== 1) fail('This party game has already ended.');
    });
    await deliverPublicParty(i, db, match, { content: 'Party game ended.', embeds: [], components: [], allowedMentions: { parse: [] } });
    return true;
  }

  if (action === 'join' || action === 'leave') {
    if (state.phase !== 'lobby') fail('This game has already started.');
    const idx = state.players.findIndex((p) => p.id === i.user.id);
    if (action === 'join') {
      if (idx !== -1) fail('You already joined this lobby.');
      const max = match.kind === 'mafia' ? 12 : 10;
      if (state.players.length >= max) fail('This lobby is full.');
      const entry = { id: i.user.id, name: i.member?.displayName || i.user.username };
      if (match.kind === 'mafia') entry.alive = true;
      state.players.push(entry);
    } else {
      if (idx === -1) fail('You are not in this lobby.');
      if (i.user.id === match.host_id) fail('The host cannot leave — click Cancel instead.');
      state.players.splice(idx, 1);
    }
    const res = db
      .prepare("UPDATE party_games SET state=?, updated_at=? WHERE id=? AND status='lobby'")
      .run(JSON.stringify(state), Date.now(), match.id);
    if (res.changes !== 1) fail('This lobby is no longer open.');
    await deliverPublicParty(i, db, match, render());
    return true;
  }

  if (action === 'start') {
    if (!isHost) fail('Only the host can start the game.');
    if (state.phase !== 'lobby') fail('This game has already started.');
    const min = match.kind === 'mafia' ? 4 : 3;
    if (state.players.length < min) fail(`At least ${min} players are needed to start.`);
    const ids = state.players.map((p) => p.id);
    if (match.kind === 'mafia') {
      state.roles = assignMafiaRoles(ids);
      state.phase = 'night';
      state.day = 1;
      state.night = { mafiaVotes: {}, doctorSave: null, detectiveChecked: null };
      state.lastEvent = null;
    } else {
      const assigned = assignSpyfall(ids);
      state.location = assigned.location;
      state.spyId = assigned.spyId;
      state.assignments = assigned.assignments;
      state.phase = 'playing';
      state.endsAt = Date.now() + state.minutes * 60_000;
      state.accuseVotes = {};
    }
    match.status = 'active';
    const res = db
      .prepare("UPDATE party_games SET status='active', state=?, updated_at=? WHERE id=? AND status='lobby'")
      .run(JSON.stringify(state), Date.now(), match.id);
    if (res.changes !== 1) fail('This lobby is no longer open.');
    await deliverPublicParty(i, db, match, render());
    return true;
  }

  if (match.kind === 'mafia') {
    const me = state.players.find((p) => p.id === i.user.id);
    if (action === 'advance') {
      if (!isHost) fail('Only the host can advance the phase early.');
      if (state.phase === 'done') fail('This game has ended.');
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status FROM party_games WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'active') fail('This game is no longer active.');
        if (state.phase === 'night') resolveMafiaNight(db, match, state);
        else if (state.phase === 'day') resolveMafiaDay(db, match, state);
        const res = db
          .prepare("UPDATE party_games SET status=?, state=?, updated_at=? WHERE id=? AND status='active'")
          .run(match.status, JSON.stringify(state), Date.now(), match.id);
        if (res.changes !== 1) fail('This game is no longer active.');
      });
      await deliverPublicParty(i, db, match, render());
      return true;
    }

    if (!me) fail('Only players in this Mafia game can use these controls.');
    const role = state.roles[i.user.id];

    if (action === 'role') {
      const teammates =
        role === 'mafia'
          ? state.players.filter((p) => p.id !== i.user.id && state.roles[p.id] === 'mafia').map((p) => `<@${p.id}>`)
          : [];
      const desc = {
        mafia: `Match or outnumber the town to win. Vote for a target each night. Tied targets survive.\n${teammates.length ? `Teammates · ${teammates.join(', ')}` : 'You are the only Mafia player.'}`,
        doctor: 'Help the town eliminate the Mafia. Protect one living player each night. You can choose yourself.',
        detective: 'Help the town eliminate the Mafia. Investigate one other player each night. Only you see the result.',
        villager: 'Help the town eliminate the Mafia. Compare stories by day and vote for a suspect. You have no night action.',
      }[role];
      const night = state.phase === 'night';
      const checked = night && role === 'detective' && state.night.detectiveChecked;
      const choice = night && (role === 'mafia' ? state.night.mafiaVotes[me.id] : role === 'doctor' ? state.night.doctorSave : null);
      const prompt = !me.alive ? 'Eliminated · You can watch but cannot act or vote.'
        : !night ? 'Discuss suspects, then select Cast Vote on the public board.'
        : checked ? `<@${checked}> is **${state.roles[checked] === 'mafia' ? 'Mafia' : 'Town'}**. Your investigation is complete.`
        : choice ? `Selected <@${choice}>. You can change your choice until dawn.`
        : role === 'villager' ? 'Wait for dawn to discuss and vote.'
        : 'Choose a player below before dawn.';
      const card = new EmbedBuilder()
        .setColor(role === 'mafia' ? 0xcd5263 : 0x38b593)
        .setTitle(`${role[0].toUpperCase() + role.slice(1)} · ${role === 'mafia' ? 'Mafia team' : 'Town'}`)
        .setDescription(desc)
        .addFields({ name: `${night ? 'Night' : 'Day'} ${state.day} · ${me.alive ? 'Alive' : 'Eliminated'}`, value: prompt });
      const components = [];
      if (state.phase === 'night' && me.alive && !checked && ['mafia', 'doctor', 'detective'].includes(role)) {
        const targets = state.players.filter((p) => p.alive && (role === 'doctor' || p.id !== i.user.id));
        if (targets.length) {
          const placeholder =
            role === 'mafia' ? 'Choose a target to eliminate' : role === 'doctor' ? 'Choose someone to protect' : 'Choose someone to investigate';
          components.push(
            new ActionRowBuilder().addComponents(
              new StringSelectMenuBuilder()
                .setCustomId(`zeta:party:nightact:${match.id}`)
                .setPlaceholder(placeholder)
                .addOptions(targets.map((p) => ({ label: p.name.slice(0, 100), value: p.id }))),
            ),
          );
        }
      }
      await i.reply({
        embeds: [card],
        components,
        flags: MessageFlags.Ephemeral,
        allowedMentions: { parse: [] },
      });
      return true;
    }

    if (action === 'nightact' && i.isStringSelectMenu?.()) {
      if (state.phase !== 'night' || !me.alive) fail('You cannot take a night action right now.');
      const targetId = i.values[0];
      const target = state.players.find((p) => p.id === targetId && p.alive);
      if (!target) fail('Choose a living player.');
      let privateMsg;
      if (role === 'mafia') {
        state.night.mafiaVotes[i.user.id] = targetId;
        privateMsg = `Mafia vote recorded for <@${target.id}>.`;
      } else if (role === 'doctor') {
        state.night.doctorSave = targetId;
        privateMsg = `You chose to protect <@${target.id}> tonight.`;
      } else if (role === 'detective') {
        if (state.night.detectiveChecked) fail('You already investigated someone tonight.');
        state.night.detectiveChecked = targetId;
        const aligned = state.roles[targetId] === 'mafia' ? 'MAFIA' : 'TOWN (not Mafia)';
        privateMsg = `Investigation · <@${target.id}> is **${aligned}**.`;
      } else {
        fail('Villagers have no night action.');
      }
      const autoResolve = nightReady(state);
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status FROM party_games WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'active') fail('This game is no longer active.');
        if (autoResolve) resolveMafiaNight(db, match, state);
        db.prepare("UPDATE party_games SET status=?, state=?, updated_at=? WHERE id=? AND status='active'").run(match.status, JSON.stringify(state), Date.now(), match.id);
      });
      if (autoResolve) await editPublicParty(i, db, match, render());
      await i.update({ content: privateMsg, embeds: [], components: [], allowedMentions: { parse: [] } });
      return true;
    }

    if (action === 'vote') {
      if (state.phase !== 'day' || !me.alive) fail('Only living players can vote during the day.');
      const living = state.players.filter((p) => p.alive);
      await i.reply({
        content: `**Day ${state.day} · Private ballot**\nChoose a living player or skip. A tie means no elimination.`,
        components: [
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`zeta:party:dayvote:${match.id}:${state.day}`)
              .setPlaceholder('Choose a player or Skip')
              .addOptions([
                ...living.map((p) => ({ label: p.name.slice(0, 100), value: p.id })),
                { label: 'Skip elimination', value: 'skip' },
              ]),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    if (action === 'dayvote' && i.isStringSelectMenu?.()) {
      if (state.phase !== 'day' || !me.alive) fail('Day voting is closed.');
      if (extra !== undefined && Number(extra) !== state.day) fail('This ballot is from an earlier day.');
      const choice = i.values[0];
      if (choice !== 'skip' && !state.players.some((p) => p.id === choice && p.alive)) {
        fail('Choose a living player or Skip elimination.');
      }
      state.dayVotes[i.user.id] = choice;
      const aliveCount = state.players.filter((p) => p.alive).length;
      const allVoted = Object.keys(state.dayVotes).length >= aliveCount;
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status FROM party_games WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'active') fail('This game is no longer active.');
        if (allVoted) resolveMafiaDay(db, match, state);
        db.prepare("UPDATE party_games SET status=?, state=?, updated_at=? WHERE id=? AND status='active'").run(match.status, JSON.stringify(state), Date.now(), match.id);
      });
      await editPublicParty(i, db, match, render());
      const label = choice === 'skip' ? 'Skip elimination' : `<@${choice}>`;
      await i.update({
        content: `Vote recorded · ${label}. ${allVoted ? 'Voting closed.' : 'Use **Cast Vote** to change it before voting closes.'}`,
        components: [], allowedMentions: { parse: [] },
      });
      return true;
    }
  }

  if (match.kind === 'spyfall') {
    const me = state.players.find((p) => p.id === i.user.id);
    if (!me) fail('Only players in this Spyfall game can use these controls.');
    if (state.phase !== 'playing') fail('This Spyfall round has ended.');

    if (state.endsAt && Date.now() >= state.endsAt) {
      const expired = expireSpyfallIfDue(db, match.id, Date.now());
      if (expired) {
        await editPublicParty(i, db, expired.match, spyfallPayload(expired.match, expired.state, color));
      }
      await i.reply({ content: 'Time expired before the Spy was caught — the Spy wins!', flags: MessageFlags.Ephemeral });
      return true;
    }

    if (action === 'card') {
      const isSpy = i.user.id === state.spyId;
      const card = new EmbedBuilder()
        .setColor(isSpy ? 0xb76be5 : 0x38b593)
        .setTitle(isSpy ? 'Spy · Location unknown' : `${state.assignments[i.user.id]} · ${state.location}`)
        .setDescription(isSpy
          ? 'Listen for clues and ask questions that fit several places. You win if time runs out, the group accuses someone else or you guess correctly.'
          : 'Answer in character without naming the location. Ask another player a question, then vote for whoever seems out of place.')
        .addFields({ name: `Round ends <t:${Math.floor(state.endsAt / 1000)}:R>`,
          value: isSpy ? '**Guess location** ends the round immediately. You get one guess.'
            : 'Try asking “What do you usually bring here?”' });
      if (isSpy) card.addFields({ name: 'Possible locations', value: SPYFALL_LOCATIONS.map(([loc]) => loc).join(' · ') });
      await i.reply({ embeds: [card], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
      return true;
    }

    if (action === 'accuse') {
      await i.reply({
        content: `Choose a suspect. **${Math.floor(state.players.length / 2) + 1} votes** for the same person end the round. You can change your vote until then.`,
        components: [
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`zeta:party:accusepick:${match.id}`)
              .setPlaceholder('Choose a suspect')
              .addOptions(state.players.filter((p) => p.id !== i.user.id).map((p) => ({ label: p.name.slice(0, 100), value: p.id }))),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    if (action === 'accusepick' && i.isStringSelectMenu?.()) {
      const suspect = i.values[0];
      if (suspect === i.user.id || !state.players.some((p) => p.id === suspect)) {
        fail('Choose another player in this game.');
      }
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status, state FROM party_games WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'active') fail('This Spyfall round has already ended.');
        const curState = JSON.parse(fresh.state);
        if (curState.endsAt && Date.now() >= curState.endsAt) fail('Time expired before the Spy was caught.');
        curState.accuseVotes[i.user.id] = suspect;
        const counts = new Map();
        for (const v of Object.values(curState.accuseVotes)) counts.set(v, (counts.get(v) || 0) + 1);
        const majority = Math.floor(curState.players.length / 2) + 1;
        let accused = null;
        for (const [id, n] of counts.entries()) {
          if (n >= majority) accused = id;
        }
        let nextStatus = 'active';
        if (accused) {
          curState.phase = 'done';
          nextStatus = 'done';
          if (accused === curState.spyId) {
            curState.winner = 'town';
            curState.lastEvent = `The group accused <@${accused}> and caught the Spy!`;
          } else {
            curState.winner = 'spy';
            curState.lastEvent = `The group falsely accused <@${accused}>! The Spy slipped away.`;
          }
        }
        const updated = db
          .prepare("UPDATE party_games SET status=?, state=?, updated_at=? WHERE id=? AND status='active'")
          .run(nextStatus, JSON.stringify(curState), Date.now(), match.id);
        if (updated.changes !== 1) fail('This Spyfall round has already ended.');
        if (accused) {
          if (accused === curState.spyId) {
            rewardUsers(db, match.guild_id, curState.players.filter((p) => p.id !== curState.spyId).map((p) => p.id), 40);
          } else {
            rewardUsers(db, match.guild_id, [curState.spyId], 40);
          }
        }
        Object.assign(state, curState);
        match.status = nextStatus;
      });
      await editPublicParty(i, db, match, render());
      await i.update({
        content: `Vote recorded for <@${suspect}>. ${state.phase === 'done' ? 'The round is over.' : 'Select **Accuse Player** again to change it.'}`,
        components: [], allowedMentions: { parse: [] },
      });
      return true;
    }

    if (action === 'spyguess') {
      if (i.user.id !== state.spyId) fail('Only the Spy can guess the location!');
      await i.reply({
        content: '**One guess only.** Selecting a location ends the round. A wrong guess gives the town the win.',
        components: [
          new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder()
              .setCustomId(`zeta:party:spyloc:${match.id}`)
              .setPlaceholder('Guess the location')
              .addOptions(SPYFALL_LOCATIONS.map(([loc]) => ({ label: loc, value: loc }))),
          ),
        ],
        flags: MessageFlags.Ephemeral,
      });
      return true;
    }

    if (action === 'spyloc' && i.isStringSelectMenu?.()) {
      if (i.user.id !== state.spyId) fail('Only the Spy can submit a location guess.');
      const guess = i.values[0];
      const correct = guess === state.location;
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status, state FROM party_games WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'active') fail('This Spyfall round has already ended.');
        const curState = JSON.parse(fresh.state);
        if (curState.endsAt && Date.now() >= curState.endsAt) fail('Time expired before the Spy was caught.');
        curState.phase = 'done';
        if (correct) {
          curState.winner = 'spy';
          curState.lastEvent = `<@${curState.spyId}> revealed as the Spy and correctly guessed **${guess}**!`;
        } else {
          curState.winner = 'town';
          curState.lastEvent = `<@${curState.spyId}> guessed **${guess}**, which was wrong!`;
        }
        const updated = db
          .prepare("UPDATE party_games SET status='done', state=?, updated_at=? WHERE id=? AND status='active'")
          .run(JSON.stringify(curState), Date.now(), match.id);
        if (updated.changes !== 1) fail('This Spyfall round has already ended.');
        if (correct) rewardUsers(db, match.guild_id, [curState.spyId], 40);
        else rewardUsers(db, match.guild_id, curState.players.filter((p) => p.id !== curState.spyId).map((p) => p.id), 40);
        Object.assign(state, curState);
        match.status = 'done';
      });
      await editPublicParty(i, db, match, render());
      await i.update({
        content: correct ? `Correct! You guessed **${guess}** and won!` : `Wrong guess (**${guess}**). The location was **${state.location}**.`,
        components: [],
      });
      return true;
    }
  }

  return false;
}

async function tick(client, { db, config }, nowMs = Date.now()) {
  const candidates = statement(db, "SELECT id FROM party_games WHERE kind='spyfall' AND status='active'")
    .all();
  const expired = [];
  for (const row of candidates) {
    const res = expireSpyfallIfDue(db, row.id, nowMs);
    if (res) expired.push(res);
  }
  for (const { match, state } of expired) {
    try {
      const guild = client?.guilds?.cache?.get(match.guild_id);
      const channel = guild?.channels?.cache?.get(match.channel_id);
      if (channel && match.message_id && channel.messages?.fetch) {
        const msg = await channel.messages.fetch(match.message_id);
        await msg.edit(spyfallPayload(match, state, config?.client?.color || '#5865F2'));
      }
    } catch {}
  }
}

function startGame(kind) {
  return (i, context) => openParty(i, context.db, context.config, kind, 8);
}

module.exports = {
  init,
  commands: [{ data, execute }],
  component,
  tick,
  startGame,
  assignMafiaRoles,
  checkMafiaWinner,
  resolveMafiaNight,
  resolveMafiaDay,
  assignSpyfall,
  SPYFALL_LOCATIONS,
};

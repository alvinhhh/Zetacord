'use strict';

const { randomBytes, randomInt } = require('node:crypto');
const { createCanvas, PngFilter } = require('@napi-rs/canvas');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ChannelType,
  EmbedBuilder,
  MessageFlags,
  ModalBuilder,
  PermissionFlagsBits: P,
  SlashCommandBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const { fail } = require('../administration/common');
const economy = require('../engagement/store');

const INVITE_TTL_MS = 300_000;

const SHIPS = [
  { name: 'Carrier', size: 5 },
  { name: 'Battleship', size: 4 },
  { name: 'Cruiser', size: 3 },
  { name: 'Submarine', size: 3 },
  { name: 'Destroyer', size: 2 },
];

const ROWS = 'ABCDEFGH';

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS boardgame_matches (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      kind TEXT NOT NULL,
      p1 TEXT NOT NULL,
      p2 TEXT NOT NULL,
      wager INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS boardgame_stats (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      draws INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, user_id, kind)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS boardgame_claims (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL CHECK(amount >= 0),
      PRIMARY KEY(guild_id, user_id)
    ) STRICT;
  `);
}

function createEmptyConnect4() {
  return {
    board: Array.from({ length: 6 }, () => new Array(7).fill(0)),
    turn: 1,
    last: null,
    winCells: [],
    winner: null,
  };
}

function dropDisc(board, col, player) {
  if (!Number.isInteger(col) || col < 0 || col > 6) return { error: 'Choose a column from 1 to 7.' };
  let row = -1;
  for (let r = 5; r >= 0; r--) {
    if (board[r][col] === 0) {
      row = r;
      break;
    }
  }
  if (row === -1) return { error: `Column ${col + 1} is full.` };
  board[row][col] = player;

  const dirs = [[0, 1], [1, 0], [1, 1], [1, -1]];
  for (const [dr, dc] of dirs) {
    const cells = [[row, col]];
    for (const sign of [-1, 1]) {
      let nr = row + dr * sign;
      let nc = col + dc * sign;
      while (nr >= 0 && nr < 6 && nc >= 0 && nc < 7 && board[nr][nc] === player) {
        cells.push([nr, nc]);
        nr += dr * sign;
        nc += dc * sign;
      }
    }
    if (cells.length >= 4) {
      return { row, winner: player, winCells: cells, draw: false };
    }
  }
  const draw = board[0].every((v) => v !== 0);
  return { row, winner: null, winCells: [], draw };
}

function panel(ctx, x, y, w, h, radius, fill, border) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (border) {
    ctx.strokeStyle = border;
    ctx.lineWidth = 2;
    ctx.stroke();
  }
}

function disc(ctx, x, y, radius, fill, border, lineWidth = 2) {
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  if (fill) {
    ctx.fillStyle = fill;
    ctx.fill();
  }
  if (border) {
    ctx.strokeStyle = border;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  }
}

function renderConnect4(state, p1Label, p2Label) {
  const canvas = createCanvas(560, 500);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b1426';
  ctx.fillRect(0, 0, 560, 500);
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  const colors = ['#b8cced', '#ff646b', '#ffdb50'];
  const winning = new Set((state.winCells || []).map(([r, c]) => r * 7 + c));
  const first = state.winCells?.[0];
  const winner = state.winner || (first && state.board[first[0]][first[1]]);
  const active = winner || (state.board[0].every(Boolean) ? 0 : state.turn);
  const banner = active ? `${active === 1 ? 'RED' : 'YELLOW'} ${winner ? 'WINS' : 'TO PLAY'}` : 'DRAW';
  panel(ctx, 186, 13, 188, 36, 18, colors[active]);
  ctx.font = 'bold 16px sans-serif';
  ctx.fillStyle = '#091324';
  ctx.fillText(banner, 280, 32);
  for (const [seat, x, name] of [[1, 35, p1Label], [2, 405, p2Label]]) {
    disc(ctx, x, 31, 10, colors[seat]);
    ctx.fillStyle = '#eef4ff';
    ctx.fillText(name, x + 77, 32, 112);
  }

  const blue = ctx.createLinearGradient(0, 94, 0, 480);
  blue.addColorStop(0, '#397be9');
  blue.addColorStop(1, '#1a409b');
  ctx.save();
  ctx.shadowColor = '#000a';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 6;
  panel(ctx, 35, 93, 490, 386, 23, blue, '#558cf0');
  ctx.restore();

  for (let c = 0; c < 7; c++) {
    const x = 76 + c * 68;
    ctx.fillStyle = state.board[0][c] ? '#7588a9' : '#d7e6ff';
    ctx.font = 'bold 18px sans-serif';
    ctx.fillText(String(c + 1), x, 73);
    for (let r = 0; r < 6; r++) {
      const y = 131 + r * 62;
      const value = state.board[r][c];
      const win = winning.has(r * 7 + c);
      const last = state.last?.[0] === r && state.last[1] === c;
      disc(ctx, x, y + 2, 27, '#598ff0');
      disc(ctx, x, y, 27, '#0b1938', '#0b3389');
      if (!value) continue;

      const face = ctx.createLinearGradient(x, y - 24, x, y + 24);
      face.addColorStop(0, value === 1 ? '#ff8886' : '#fff18a');
      face.addColorStop(0.45, colors[value]);
      face.addColorStop(1, value === 1 ? '#dd314e' : '#f1a32d');
      ctx.save();
      if (win) {
        ctx.shadowColor = '#ffffff';
        ctx.shadowBlur = 12;
      }
      disc(ctx, x, y, 24, face, win ? '#ffffff' : '#ffffff52', win ? 4 : 1);
      ctx.restore();
      disc(ctx, x, y, 17, null, last ? '#132244' : '#70262844', last ? 4 : 1.5);
      if (last) disc(ctx, x, y, 13.5, null, '#fff', 2);
    }
  }
  return canvas.toBuffer('image/png', { compressionLevel: 1, filters: PngFilter.None });
}

function generateFleet() {
  const occupied = new Set();
  const fleet = [];
  for (const ship of SHIPS) {
    let placed = false;
    for (let attempt = 0; attempt < 200; attempt++) {
      const horizontal = randomInt(2) === 0;
      const r = randomInt(horizontal ? 8 : 8 - ship.size + 1);
      const c = randomInt(horizontal ? 8 - ship.size + 1 : 8);
      const cells = [];
      let clash = false;
      for (let k = 0; k < ship.size; k++) {
        const cr = horizontal ? r : r + k;
        const cc = horizontal ? c + k : c;
        const key = `${cr},${cc}`;
        if (occupied.has(key)) {
          clash = true;
          break;
        }
        cells.push([cr, cc]);
      }
      if (!clash) {
        for (const [cr, cc] of cells) occupied.add(`${cr},${cc}`);
        fleet.push({ name: ship.name, size: ship.size, cells });
        placed = true;
        break;
      }
    }
    if (!placed) throw new Error('Could not generate Battleship fleet.');
  }
  return fleet;
}

function createBattleshipState() {
  return {
    turn: 1,
    fleets: { 1: generateFleet(), 2: generateFleet() },
    shots: { 1: [], 2: [] },
    log: [],
    winner: null,
  };
}

function parseCoordinate(raw) {
  const clean = String(raw || '').trim().toUpperCase();
  const m = /^([A-H])\s*([1-8])$/.exec(clean);
  if (!m) return null;
  return { row: ROWS.indexOf(m[1]), col: Number(m[2]) - 1, label: `${m[1]}${m[2]}` };
}

function shipSunk(ship, shots) {
  const hitSet = new Set(shots.map((s) => `${s.r},${s.c}`));
  return ship.cells.every(([r, c]) => hitSet.has(`${r},${c}`));
}

function fireBattleship(state, player, rawCoord) {
  const coord = parseCoordinate(rawCoord);
  if (!coord) return { error: 'Enter a coordinate from A1 to H8 (for example, B4).' };
  const myShots = state.shots[player];
  if (myShots.some((s) => s.r === coord.row && s.c === coord.col)) {
    return { error: `You already fired at ${coord.label}.` };
  }
  const enemy = player === 1 ? 2 : 1;
  const enemyFleet = state.fleets[enemy];
  const hitShip = enemyFleet.find((ship) => ship.cells.some(([r, c]) => r === coord.row && c === coord.col));
  const shot = { r: coord.row, c: coord.col, label: coord.label, hit: Boolean(hitShip) };
  myShots.push(shot);

  const sunkName = hitShip && shipSunk(hitShip, myShots) ? hitShip.name : null;
  const allSunk = enemyFleet.every((ship) => shipSunk(ship, myShots));
  if (allSunk) state.winner = player;
  else state.turn = enemy;

  return { hit: Boolean(hitShip), sunkName, won: allSunk, label: coord.label };
}

function drawGrid(ctx, ox, oy, title, fleet, shots, revealShips) {
  const cell = 40;
  ctx.textAlign = 'center';
  ctx.fillStyle = '#edf5ff';
  ctx.font = 'bold 19px sans-serif';
  ctx.fillText(title, ox + cell * 4, oy - 46);
  ctx.fillStyle = '#a7c6e9';
  ctx.font = 'bold 16px sans-serif';
  for (let i = 0; i < 8; i++) {
    ctx.fillText(String(i + 1), ox + i * cell + 20, oy - 14);
    ctx.fillText(ROWS[i], ox - 16, oy + i * cell + 20);
  }
  for (let r = 0; r < 8; r++) {
    for (let c = 0; c < 8; c++) {
      panel(ctx, ox + c * cell + 1, oy + r * cell + 1, 38, 38, 6, '#153755');
    }
  }

  // Only draw a target ship's outline after every one of its cells has been hit.
  const sunk = new Set();
  for (const ship of fleet) {
    const destroyed = shipSunk(ship, shots);
    if (!revealShips && !destroyed) continue;
    if (destroyed) for (const [r, c] of ship.cells) sunk.add(8 * r + c);
    const [row, col] = ship.cells[0];
    const [endRow, endCol] = ship.cells.at(-1);
    panel(ctx, ox + col * cell + 5, oy + row * cell + 5,
      (endCol - col + 1) * cell - 10, (endRow - row + 1) * cell - 10, 14,
      destroyed ? '#8b3145' : '#3c81a6', destroyed ? '#ff94a3' : '#7ddaf5');
  }
  for (const shot of shots) {
    const x = ox + shot.c * cell + 20;
    const y = oy + shot.r * cell + 20;
    if (shot.hit) {
      if (!sunk.has(8 * shot.r + shot.c)) disc(ctx, x, y, 13, '#e8523c');
      ctx.strokeStyle = '#ffffff';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(x - 6, y - 6);
      ctx.lineTo(x + 6, y + 6);
      ctx.moveTo(x - 6, y + 6);
      ctx.lineTo(x + 6, y - 6);
      ctx.stroke();
    } else disc(ctx, x, y, 5, '#e4f5ff');
    if (shot === shots.at(-1)) panel(ctx, x - 18, y - 18, 36, 36, 6, '#0000', '#ffda76');
  }
}

function renderBattleshipPrivate(state, player) {
  const enemy = player === 1 ? 2 : 1;
  const canvas = createCanvas(760, 446);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b1629';
  ctx.fillRect(0, 0, 760, 446);
  ctx.textBaseline = 'middle';
  drawGrid(ctx, 42, 72, 'Your fleet', state.fleets[player], state.shots[enemy], true);
  drawGrid(ctx, 416, 72, 'Target radar', state.fleets[enemy], state.shots[player], false);
  ctx.textAlign = 'left';
  ctx.font = 'bold 16px sans-serif';
  for (const [label, x, color] of [
    ['Ship', 70, '#7ddaf5'], ['Hit', 202, '#ff7459'], ['Miss', 314, '#e4f5ff'],
    ['Sunk', 438, '#ff94a3'], ['Last shot', 575, '#ffda76'],
  ]) {
    if (label === 'Last shot') panel(ctx, x, 411, 17, 17, 4, '#0000', color);
    else if (label === 'Ship' || label === 'Sunk') panel(ctx, x - 4, 414, 24, 11, 6, color);
    else disc(ctx, x + 8, 419, label === 'Miss' ? 5 : 8, color);
    ctx.fillStyle = '#e3eefb';
    ctx.fillText(label, x + 28, 420);
  }
  return canvas.toBuffer('image/png', { compressionLevel: 1, filters: PngFilter.None });
}

function renderBattleshipStatus(state, p1Label, p2Label) {
  const canvas = createCanvas(600, 184);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#0b1629';
  ctx.fillRect(0, 0, 600, 184);
  ctx.textBaseline = 'middle';
  for (const [idx, label, x] of [[1, p1Label, 14], [2, p2Label, 308]]) {
    const alive = state.fleets[idx].filter((s) => !shipSunk(s, state.shots[3 - idx])).length;
    const hits = state.shots[idx].filter((s) => s.hit).length;
    const active = (state.winner || state.turn) === idx;
    const accent = state.winner ? '#6fe4b5' : '#7ddaf5';
    panel(ctx, x, 14, 278, 156, 16, '#152a43', active ? accent : '#213b59');
    ctx.fillStyle = '#f0f6ff';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(label, x + 18, 44, 140);
    if (active) {
      panel(ctx, x + 172, 30, 90, 28, 14, accent);
      ctx.fillStyle = '#101f37';
      ctx.font = 'bold 13px sans-serif';
      ctx.fillText(state.winner ? 'WINNER' : 'TO FIRE', x + 186, 45);
    }
    ctx.fillStyle = '#cfdef1';
    ctx.font = '16px sans-serif';
    ctx.fillText(`${alive} of ${SHIPS.length} ships afloat`, x + 18, 82);
    for (let j = 0; j < SHIPS.length; j++) panel(ctx, x + 18 + j * 49, 101, 44, 8, 4, j < alive ? '#7ddaf5' : '#405474');
    ctx.fillStyle = '#cfdef1';
    ctx.fillText(`Hits  ${hits}   ·   Shots  ${state.shots[idx].length}`, x + 18, 139);
  }
  return canvas.toBuffer('image/png', { compressionLevel: 1, filters: PngFilter.None });
}

function debitCoins(db, guildId, userId, amount) {
  if (!amount) return;
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
  const bal = economy.member(db, guildId, userId).coins;
  if (bal < amount) fail(`<@${userId}> does not have ${amount} server coins for this wager.`);
  db.prepare('UPDATE engagement_members SET coins=coins-? WHERE guild_id=? AND user_id=?').run(amount, guildId, userId);
}

function creditCoins(db, guildId, userId, amount) {
  if (!amount) return { credited: 0, held: 0 };
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
  const bal = economy.member(db, guildId, userId).coins;
  const room = Math.max(0, economy.MAX - bal);
  const credited = Math.min(amount, room);
  const held = amount - credited;
  if (credited > 0) {
    db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(credited, guildId, userId);
  }
  if (held > 0) {
    db.prepare(`
      INSERT INTO boardgame_claims(guild_id,user_id,amount) VALUES(?,?,?)
      ON CONFLICT(guild_id,user_id) DO UPDATE SET amount=amount+excluded.amount
    `).run(guildId, userId, held);
  }
  return { credited, held };
}

function payoutNote(wager, settlement) {
  if (!wager) return '';
  if (!settlement) return `\nPot · **${wager * 2} coins**`;
  const credited = `\nPaid **${settlement.credited} coins**`;
  if (!settlement.held) return credited;
  return `${credited} · **${settlement.held} held** at the balance cap. Spend coins, then use \`/boardgame claim\`.`;
}

function recordStat(db, guildId, kind, p1, p2, winner) {
  const bump = (uid, w, l, d) =>
    db.prepare(`
      INSERT INTO boardgame_stats(guild_id,user_id,kind,wins,losses,draws)
      VALUES(?,?,?,?,?,?)
      ON CONFLICT(guild_id,user_id,kind) DO UPDATE SET
        wins=wins+excluded.wins, losses=losses+excluded.losses, draws=draws+excluded.draws
    `).run(guildId, uid, kind, w, l, d);
  if (winner === 1) { bump(p1, 1, 0, 0); bump(p2, 0, 1, 0); }
  else if (winner === 2) { bump(p1, 0, 1, 0); bump(p2, 1, 0, 0); }
  else { bump(p1, 0, 0, 1); bump(p2, 0, 0, 1); }
}

async function verifyBoardChannel(i, userIds) {
  const guild = i.guild;
  if (!guild || !i.channelId) return null;
  let channel = i.channel;
  try {
    if (guild.channels?.fetch) {
      channel = await guild.channels.fetch(i.channelId, { force: true });
    }
  } catch (error) {
    if ([10003, 10007, 50001, 50013].includes(error?.code)) return null;
    throw error;
  }
  if (!channel || (channel.guildId && channel.guildId !== guild.id)) return null;
  const isThread = Boolean(
    channel.isThread?.() ||
      [ChannelType.PublicThread, ChannelType.PrivateThread, ChannelType.AnnouncementThread].includes(channel.type),
  );
  if (isThread && (channel.locked || channel.archived)) return null;
  if (!channel.isSendable?.() && typeof channel.send !== 'function') return null;

  const sendPerm = isThread ? P.SendMessagesInThreads : P.SendMessages;
  for (const uid of userIds) {
    let member;
    try {
      if (guild.members?.fetch) member = await guild.members.fetch({ user: uid, force: true });
      else if (uid === i.user.id) member = i.member;
      else member = i.options?.getMember?.('opponent');
    } catch (error) {
      if ([10007, 10013, 50001, 50013].includes(error?.code)) return null;
      throw error;
    }
    if (!member || member.id !== uid || member.user?.bot) return null;
    const access = channel.permissionsFor?.(member);
    if (!access?.has([P.ViewChannel, sendPerm])) return null;
    if (channel.type === ChannelType.PrivateThread && !access.has(P.ManageThreads) && channel.members?.fetch) {
      try {
        const joined = await channel.members.fetch({ member: uid, force: true });
        if (joined?.id !== uid) return null;
      } catch (error) {
        if ([10007, 50001, 50013].includes(error?.code)) return null;
        throw error;
      }
    }
  }
  let me = guild.members?.me;
  try {
    if (guild.members?.fetchMe) me = await guild.members.fetchMe({ force: true });
  } catch (error) {
    if ([10007, 50001, 50013].includes(error?.code)) return null;
    throw error;
  }
  const botAccess = me && channel.permissionsFor?.(me);
  if (!botAccess?.has([P.ViewChannel, sendPerm, P.AttachFiles])) return null;
  if (channel.type === ChannelType.PrivateThread && !botAccess.has(P.ManageThreads) && channel.members?.fetch) {
    try {
      const joined = await channel.members.fetch({ member: me.id, force: true });
      if (joined?.id !== me.id) return null;
    } catch (error) {
      if ([10007, 50001, 50013].includes(error?.code)) return null;
      throw error;
    }
  }
  return channel;
}

function connect4Message(match, state) {
  const png = renderConnect4(state, 'Player 1', 'Player 2');
  const finished = match.status !== 'active';
  const rows = [];
  if (!finished) {
    const r1 = new ActionRowBuilder();
    for (let c = 0; c < 4; c++) {
      r1.addComponents(
        new ButtonBuilder()
          .setCustomId(`zeta:bg:c4:${match.id}:${c}`)
          .setLabel(String(c + 1))
          .setStyle(ButtonStyle.Primary)
          .setDisabled(state.board[0][c] !== 0),
      );
    }
    const r2 = new ActionRowBuilder();
    for (let c = 4; c < 7; c++) {
      r2.addComponents(
        new ButtonBuilder()
          .setCustomId(`zeta:bg:c4:${match.id}:${c}`)
          .setLabel(String(c + 1))
          .setStyle(ButtonStyle.Primary)
          .setDisabled(state.board[0][c] !== 0),
      );
    }
    r2.addComponents(new ButtonBuilder().setCustomId(`zeta:bg:resign:${match.id}`).setLabel('Resign').setStyle(ButtonStyle.Danger));
    rows.push(r1, r2);
  }
  const turnUser = state.turn === 1 ? match.p1 : match.p2;
  let headline;
  if (state.winner === 1 || state.winner === 2) {
    const winnerId = state.winner === 1 ? match.p1 : match.p2;
    const reason = state.finishReason === 'resign' ? ' wins by resignation!' : ' wins!';
    headline = `Connect 4 · <@${winnerId}>${reason}${payoutNote(match.wager, state.settlement)}`;
  } else if (match.status === 'draw') {
    const held = (state.settlement?.p1?.held || 0) + (state.settlement?.p2?.held || 0);
    const note = !match.wager ? '' : held > 0
      ? `\nStakes refunded · ${held} coins held at the balance cap. Use \`/boardgame claim\` after spending coins.`
      : `\nRefunded **${match.wager} coins** to each player.`;
    headline = `Connect 4 · Draw!${note}`;
  } else {
    headline = `**Connect 4** · 🔴 <@${match.p1}> vs 🟡 <@${match.p2}>\n<@${turnUser}>, choose a column.${match.wager ? ` · Pot **${match.wager * 2} coins**` : ''}`;
  }
  return {
    content: headline,
    files: [{ attachment: png, name: 'connect4.png', description: 'Columns 1–7, top to bottom. R red, Y yellow, dash empty.\n' + state.board.map((row) => row.map((v) => '-RY'[v]).join(' ')).join('\n') }],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

function battleshipMessage(match, state) {
  const png = renderBattleshipStatus(state, 'Player 1', 'Player 2');
  const finished = match.status !== 'active';
  const rows = [];
  if (!finished) {
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:bg:bsview:${match.id}`).setLabel('My Fleet & Radar').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`zeta:bg:bsfire:${match.id}`).setLabel('Fire Shot').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`zeta:bg:resign:${match.id}`).setLabel('Resign').setStyle(ButtonStyle.Danger),
      ),
    );
  }
  const turnUser = state.turn === 1 ? match.p1 : match.p2;
  const recent = state.log.slice(-3).join('\n');
  let headline;
  if (state.winner === 1 || state.winner === 2) {
    const winnerId = state.winner === 1 ? match.p1 : match.p2;
    const reason = state.finishReason === 'resign' ? ' won by resignation!' : ' sank the enemy fleet!';
    headline = `Battleship · <@${winnerId}>${reason}${payoutNote(match.wager, state.settlement)}`;
  } else {
    headline = `**Battleship** · P1 <@${match.p1}> vs P2 <@${match.p2}>\n<@${turnUser}>, choose a target from A1 to H8.${match.wager ? ` · Pot **${match.wager * 2} coins**` : ''}`;
  }
  return {
    content: recent ? `${headline}\n${recent}` : headline,
    files: [{ attachment: png, name: 'battleship.png', description: 'Battleship scoreboard' }],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

function inviteMessage(match, expiresAt) {
  const label = match.kind === 'connect4' ? 'Connect 4' : 'Battleship';
  const wagerText = match.wager ? ` · **${match.wager} coins** each on acceptance · **${2 * match.wager}** in the pot` : '';
  const expiryText = expiresAt ? ` (expires <t:${Math.floor(expiresAt / 1000)}:R>)` : '';
  return {
    content: `<@${match.p1}> challenged <@${match.p2}> to **${label}**${wagerText}!${expiryText}`,
    components: [
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:bg:accept:${match.id}`).setLabel('Accept').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`zeta:bg:decline:${match.id}`).setLabel('Decline').setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(`zeta:bg:cancel:${match.id}`).setLabel('Cancel').setStyle(ButtonStyle.Secondary),
      ),
    ],
    allowedMentions: { users: [match.p2] },
  };
}

const data = new SlashCommandBuilder()
  .setName('boardgame')
  .setDescription('Play Connect 4 or Battleship with rendered game boards')
  .setDMPermission(false)
  .addSubcommand((s) =>
    s
      .setName('connect4')
      .setDescription('Challenge a member to Connect 4')
      .addUserOption((o) => o.setName('opponent').setDescription('Member to challenge').setRequired(true))
      .addIntegerOption((o) => o.setName('wager').setDescription('Optional server-coin wager each (0–50000)').setMinValue(0).setMaxValue(50000)),
  )
  .addSubcommand((s) =>
    s
      .setName('battleship')
      .setDescription('Challenge a member to Battleship with private fleet boards')
      .addUserOption((o) => o.setName('opponent').setDescription('Member to challenge').setRequired(true))
      .addIntegerOption((o) => o.setName('wager').setDescription('Optional server-coin wager each (0–50000)').setMinValue(0).setMaxValue(50000)),
  )
  .addSubcommand((s) =>
    s
      .setName('resume')
      .setDescription('Repost your active Connect 4 or Battleship board in this channel')
      .addStringOption((o) => o.setName('match-id').setDescription('Optional match ID (defaults to your latest active match)').setMaxLength(32)),
  )
  .addSubcommand((s) =>
    s.setName('claim').setDescription('Collect wager coins held above the coin balance cap'),
  )
  .addSubcommand((s) =>
    s
      .setName('stats')
      .setDescription('Show Connect 4 and Battleship records')
      .addUserOption((o) => o.setName('member').setDescription('Member to inspect')),
  );

async function createMatch(i, db, kind, opponent, wager = 0) {
  if (!opponent || opponent.bot || opponent.id === i.user.id) {
    fail('Choose another human member in this server.');
  }
  const deferred = typeof i.deferReply === 'function';
  if (deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
  const respond = (payload) => (deferred ? i.editReply(payload) : i.reply({ ...payload, flags: MessageFlags.Ephemeral }));

  const channel = await verifyBoardChannel(i, [i.user.id, opponent.id]);
  if (!channel) {
    fail('Both players and Zetacord need permission to view and post images in an active channel.');
  }

  if (wager > 0) {
    const bal = economy.member(db, i.guildId, i.user.id).coins;
    if (bal < wager) fail(`You need at least ${wager} server coins to propose that wager.`);
  }

  const now = Date.now();
  const id = randomBytes(6).toString('hex');
  const initialState = kind === 'connect4' ? createEmptyConnect4() : createBattleshipState();
  initialState.expiresAt = now + INVITE_TTL_MS;
  initialState.rev = 0;
  const match = {
    id,
    guild_id: i.guildId,
    channel_id: channel.id,
    message_id: null,
    kind,
    p1: i.user.id,
    p2: opponent.id,
    wager,
    status: 'pending',
    state: JSON.stringify(initialState),
    updated_at: now,
  };
  db.prepare(`
    INSERT INTO boardgame_matches(id,guild_id,channel_id,message_id,kind,p1,p2,wager,status,state,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?)
  `).run(match.id, match.guild_id, match.channel_id, null, match.kind, match.p1, match.p2, match.wager, match.status, match.state, match.updated_at);

  let sent;
  try {
    sent = await channel.send(inviteMessage(match, initialState.expiresAt));
  } catch (error) {
    db.prepare('DELETE FROM boardgame_matches WHERE id=?').run(match.id);
    throw error;
  }
  db.prepare('UPDATE boardgame_matches SET message_id=? WHERE id=?').run(sent.id, match.id);
  return respond({
    content: `Challenge posted in <#${channel.id}> (match \`${match.id}\`).`,
    allowedMentions: { parse: [] },
  });
}

async function execute(i, { db, config }) {
  const sub = i.options.getSubcommand();
  if (sub === 'claim') {
    const res = economy.transaction(db, () => {
      const row = db.prepare('SELECT amount FROM boardgame_claims WHERE guild_id=? AND user_id=?').get(i.guildId, i.user.id);
      if (!row || row.amount <= 0) fail('You have no held board-game wager coins to claim.');
      db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(i.guildId, i.user.id);
      const bal = economy.member(db, i.guildId, i.user.id).coins;
      const room = Math.max(0, economy.MAX - bal);
      if (room <= 0) fail('Your server coin balance is at the cap. Spend coins before claiming.');
      const take = Math.min(row.amount, room);
      const left = row.amount - take;
      db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(take, i.guildId, i.user.id);
      if (left > 0) db.prepare('UPDATE boardgame_claims SET amount=? WHERE guild_id=? AND user_id=?').run(left, i.guildId, i.user.id);
      else db.prepare('DELETE FROM boardgame_claims WHERE guild_id=? AND user_id=?').run(i.guildId, i.user.id);
      return { take, left };
    });
    return i.reply({
      content: res.left > 0 ? `Claimed **${res.take} coins** · **${res.left} still held**. Spend coins before claiming again.` : `Claimed **${res.take} coins**.`,
      flags: MessageFlags.Ephemeral,
    });
  }

  if (sub === 'resume') {
    const matchId = i.options.getString('match-id')?.trim();
    const match = matchId
      ? db
          .prepare("SELECT * FROM boardgame_matches WHERE id=? AND guild_id=? AND status IN ('active','won','draw')")
          .get(matchId, i.guildId)
      : db
          .prepare("SELECT * FROM boardgame_matches WHERE guild_id=? AND status='active' AND (p1=? OR p2=?) ORDER BY updated_at DESC LIMIT 1")
          .get(i.guildId, i.user.id, i.user.id);
    if (!match || (match.p1 !== i.user.id && match.p2 !== i.user.id)) {
      fail('No active Connect 4 or Battleship match found for you.');
    }
    const deferred = typeof i.deferReply === 'function';
    if (deferred) await i.deferReply({ flags: MessageFlags.Ephemeral });
    const respond = (payload) => (deferred ? i.editReply(payload) : i.reply({ ...payload, flags: MessageFlags.Ephemeral }));

    const channel = await verifyBoardChannel(i, [match.p1, match.p2]);
    if (!channel) fail('Both players and Zetacord need permission to post images in this channel.');
    const freshBefore = db.prepare('SELECT * FROM boardgame_matches WHERE id=? AND guild_id=?').get(match.id, i.guildId);
    if (!freshBefore || !['active', 'won', 'draw'].includes(freshBefore.status)) {
      fail('This match is no longer available to restore.');
    }
    const beforeState = JSON.parse(freshBefore.state);
    const beforeRev = beforeState.rev || 0;
    const renderFor = (m, s) => (m.kind === 'connect4' ? connect4Message(m, s) : battleshipMessage(m, s));
    const sent = await channel.send(renderFor(freshBefore, beforeState));

    const freshAfter = db.prepare('SELECT * FROM boardgame_matches WHERE id=? AND guild_id=?').get(match.id, i.guildId);
    db.prepare('UPDATE boardgame_matches SET channel_id=?, message_id=?, updated_at=? WHERE id=?').run(
      channel.id,
      sent.id,
      Date.now(),
      match.id,
    );
    if (freshAfter) {
      const afterState = JSON.parse(freshAfter.state);
      if ((afterState.rev || 0) !== beforeRev || freshAfter.status !== freshBefore.status) {
        try {
          if (typeof sent.edit === 'function') await sent.edit(renderFor(freshAfter, afterState));
        } catch {}
      }
    }
    return respond({ content: `Restored board for match \`${match.id}\` in <#${channel.id}>.` });
  }

  if (sub === 'stats') {
    const target = i.options.getUser('member') || i.user;
    const rows = db
      .prepare('SELECT kind,wins,losses,draws FROM boardgame_stats WHERE guild_id=? AND user_id=? ORDER BY kind')
      .all(i.guildId, target.id);
    const held = db.prepare('SELECT amount FROM boardgame_claims WHERE guild_id=? AND user_id=?').get(i.guildId, target.id)?.amount || 0;
    const embed = new EmbedBuilder()
      .setColor(config?.client?.color || '#5865F2')
      .setTitle(`Board game stats · ${target.username}`)
      .setDescription(
        rows.length
          ? rows.map((r) => `**${r.kind === 'connect4' ? 'Connect 4' : 'Battleship'}:** ${r.wins}W – ${r.losses}L – ${r.draws}D`).join('\n')
          : 'No completed Connect 4 or Battleship games yet.',
      );
    if (held > 0) embed.addFields({ name: 'Claimable wager coins', value: `${held} (use \`/boardgame claim\`)` });
    return i.reply({ embeds: [embed], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
  }
  const opponent = i.options.getUser('opponent', true);
  const wager = i.options.getInteger('wager') ?? 0;
  return createMatch(i, db, sub, opponent, wager);
}

async function component(i, { db }) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:bg:')) return false;
  const [, , action, matchId, extra] = i.customId.split(':');
  const match = db.prepare('SELECT * FROM boardgame_matches WHERE id=? AND guild_id=?').get(matchId, i.guildId);
  if (!match) {
    await i.reply({ content: 'This board game match no longer exists.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const state = JSON.parse(match.state);
  const role = i.user.id === match.p1 ? 1 : i.user.id === match.p2 ? 2 : 0;

  if (action === 'accept' || action === 'decline' || action === 'cancel') {
    if (action === 'accept' && match.status === 'active' && role === 2) {
      const payload = match.kind === 'connect4' ? connect4Message(match, state) : battleshipMessage(match, state);
      await i.update(payload);
      return true;
    }
    if (match.status === 'accepting') {
      await i.reply({ content: 'This challenge is currently being accepted. Try again in a moment.', flags: MessageFlags.Ephemeral });
      return true;
    }
    if (match.status !== 'pending') {
      await i.reply({ content: 'This challenge is no longer pending.', flags: MessageFlags.Ephemeral });
      return true;
    }
    if (action === 'cancel' && role !== 1) fail('Only the challenger can cancel.');
    if ((action === 'accept' || action === 'decline') && role !== 2) fail('Only the challenged player can respond.');
    if (action !== 'accept') {
      const res = db
        .prepare("UPDATE boardgame_matches SET status=?, updated_at=? WHERE id=? AND status='pending'")
        .run(action === 'decline' ? 'declined' : 'canceled', Date.now(), match.id);
      if (res.changes !== 1) fail('This challenge is no longer pending.');
      await i.update({ content: `Challenge ${action === 'decline' ? 'declined' : 'canceled'}.`, components: [], allowedMentions: { parse: [] } });
      return true;
    }
    const expiresAt = state.expiresAt || match.updated_at + INVITE_TTL_MS;
    if (Date.now() > expiresAt) {
      db.prepare("UPDATE boardgame_matches SET status='expired', updated_at=? WHERE id=? AND status='pending'").run(Date.now(), match.id);
      await i.update({ content: 'This challenge expired.', components: [], allowedMentions: { parse: [] } });
      return true;
    }

    economy.transaction(db, () => {
      const res = db
        .prepare("UPDATE boardgame_matches SET status='accepting', updated_at=? WHERE id=? AND status='pending'")
        .run(Date.now(), match.id);
      if (res.changes !== 1) fail('This challenge is no longer pending.');
      if (match.wager > 0) {
        debitCoins(db, match.guild_id, match.p1, match.wager);
        debitCoins(db, match.guild_id, match.p2, match.wager);
      }
    });
    match.status = 'active';
    const payload = match.kind === 'connect4' ? connect4Message(match, state) : battleshipMessage(match, state);
    try {
      await i.update(payload);
    } catch (error) {
      economy.transaction(db, () => {
        const res = db
          .prepare("UPDATE boardgame_matches SET status='canceled', updated_at=? WHERE id=? AND status='accepting'")
          .run(Date.now(), match.id);
        if (res.changes === 1 && match.wager > 0) {
          creditCoins(db, match.guild_id, match.p1, match.wager);
          creditCoins(db, match.guild_id, match.p2, match.wager);
        }
      });
      throw error;
    }
    db.prepare("UPDATE boardgame_matches SET status='active', updated_at=? WHERE id=? AND status='accepting'").run(Date.now(), match.id);
    return true;
  }

  if (!role) fail('Only the two players in this match can use these controls.');
  if (match.status !== 'active') fail('This match is not active.');

  if (action === 'resign') {
    const winner = role === 1 ? 2 : 1;
    state.winner = winner;
    state.finishReason = 'resign';
    state.rev = (state.rev || 0) + 1;
    economy.transaction(db, () => {
      const cur = db.prepare('SELECT status FROM boardgame_matches WHERE id=?').get(match.id);
      if (cur?.status !== 'active') fail('This match has already ended.');
      if (match.wager > 0) {
        state.settlement = creditCoins(db, match.guild_id, winner === 1 ? match.p1 : match.p2, match.wager * 2);
      }
      const res = db
        .prepare("UPDATE boardgame_matches SET status='won', state=?, updated_at=? WHERE id=? AND status='active'")
        .run(JSON.stringify(state), Date.now(), match.id);
      if (res.changes !== 1) fail('This match has already ended.');
      recordStat(db, match.guild_id, match.kind, match.p1, match.p2, winner);
    });
    match.status = 'won';
    const payload = match.kind === 'connect4' ? connect4Message(match, state) : battleshipMessage(match, state);
    await i.update(payload);
    return true;
  }

  if (action === 'c4' && match.kind === 'connect4') {
    if (state.turn !== role) fail('It is the other player’s turn.');
    const col = Number(extra);
    const res = dropDisc(state.board, col, role);
    if (res.error) fail(res.error);
    state.last = [res.row, col];
    state.winCells = res.winCells;
    state.rev = (state.rev || 0) + 1;
    if (res.winner) {
      state.winner = res.winner;
      state.finishReason = 'connect4';
      match.status = 'won';
    } else if (res.draw) {
      match.status = 'draw';
    } else {
      state.turn = role === 1 ? 2 : 1;
    }
    economy.transaction(db, () => {
      const cur = db.prepare('SELECT status FROM boardgame_matches WHERE id=?').get(match.id);
      if (cur?.status !== 'active') fail('This match has already ended.');
      if (match.status === 'won') {
        if (match.wager > 0) {
          state.settlement = creditCoins(db, match.guild_id, state.winner === 1 ? match.p1 : match.p2, match.wager * 2);
        }
        recordStat(db, match.guild_id, 'connect4', match.p1, match.p2, state.winner);
      } else if (match.status === 'draw') {
        if (match.wager > 0) {
          state.settlement = {
            p1: creditCoins(db, match.guild_id, match.p1, match.wager),
            p2: creditCoins(db, match.guild_id, match.p2, match.wager),
          };
        }
        recordStat(db, match.guild_id, 'connect4', match.p1, match.p2, 0);
      }
      db.prepare("UPDATE boardgame_matches SET status=?, state=?, updated_at=? WHERE id=? AND status='active'").run(
        match.status,
        JSON.stringify(state),
        Date.now(),
        match.id,
      );
    });
    await i.update(connect4Message(match, state));
    return true;
  }

  if (match.kind === 'battleship' && action === 'bsview') {
    const png = renderBattleshipPrivate(state, role);
    const canReroll = state.shots[1].length === 0 && state.shots[2].length === 0;
    const btns = [
      new ButtonBuilder().setCustomId(`zeta:bg:bsfire:${match.id}`).setLabel('Fire Shot').setStyle(ButtonStyle.Success).setDisabled(state.turn !== role),
    ];
    if (canReroll) {
      btns.push(new ButtonBuilder().setCustomId(`zeta:bg:bsreroll:${match.id}`).setLabel('Re-randomize Fleet').setStyle(ButtonStyle.Secondary));
    }
    await i.reply({
      content: (state.turn === role ? '**Your turn** · Fire at a radar coordinate, e.g. `B4`.' : '**Opponent’s turn** · Check your fleet and radar.') +
        (canReroll ? '\nYou can change your fleet until the first shot.' : ''),
      files: [{ attachment: png, name: 'fleet.png', description: 'Private Battleship fleet and radar' }],
      components: [new ActionRowBuilder().addComponents(...btns)],
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (match.kind === 'battleship' && action === 'bsreroll') {
    if (state.shots[1].length > 0 || state.shots[2].length > 0) {
      fail('You can only re-randomize your fleet before any shots are fired.');
    }
    state.fleets[role] = generateFleet();
    db.prepare('UPDATE boardgame_matches SET state=?, updated_at=? WHERE id=?').run(JSON.stringify(state), Date.now(), match.id);
    const png = renderBattleshipPrivate(state, role);
    await i.update({
      content: state.turn === role ? 'New fleet · **Your turn**. Choose a target from A1 to H8.' : 'New fleet · Waiting for your opponent to fire.',
      files: [{ attachment: png, name: 'fleet.png', description: 'Private Battleship fleet and radar' }],
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`zeta:bg:bsfire:${match.id}`).setLabel('Fire Shot').setStyle(ButtonStyle.Success).setDisabled(state.turn !== role),
          new ButtonBuilder().setCustomId(`zeta:bg:bsreroll:${match.id}`).setLabel('Re-randomize Fleet').setStyle(ButtonStyle.Secondary),
        ),
      ],
    });
    return true;
  }

  if (match.kind === 'battleship' && action === 'bsfire' && i.isButton?.()) {
    if (state.turn !== role) fail('Wait for your turn before firing.');
    const modal = new ModalBuilder()
      .setCustomId(`zeta:bg:bsmodal:${match.id}`)
      .setTitle('Battleship · Fire Shot')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('coord')
            .setLabel('Coordinate (A1 to H8)')
            .setPlaceholder('B4')
            .setStyle(TextInputStyle.Short)
            .setMinLength(2)
            .setMaxLength(3)
            .setRequired(true),
        ),
      );
    await i.showModal(modal);
    return true;
  }

  if (match.kind === 'battleship' && action === 'bsmodal' && i.isModalSubmit?.()) {
    if (state.turn !== role) fail('It is no longer your turn.');
    const coord = i.fields.getTextInputValue('coord');
    const res = fireBattleship(state, role, coord);
    if (res.error) fail(res.error);
    const entry = res.hit
      ? `<@${i.user.id}> fired at **${res.label}** — **HIT!${res.sunkName ? ` Sank the ${res.sunkName}!` : ''}**`
      : `<@${i.user.id}> fired at **${res.label}** — Miss.`;
    state.log.push(entry);
    state.rev = (state.rev || 0) + 1;
    if (res.won) {
      match.status = 'won';
      state.finishReason = 'sunk';
    }

    economy.transaction(db, () => {
      const cur = db.prepare('SELECT status FROM boardgame_matches WHERE id=?').get(match.id);
      if (cur?.status !== 'active') fail('This match has already ended.');
      if (res.won) {
        if (match.wager > 0) {
          state.settlement = creditCoins(db, match.guild_id, i.user.id, match.wager * 2);
        }
        recordStat(db, match.guild_id, 'battleship', match.p1, match.p2, role);
      }
      db.prepare('UPDATE boardgame_matches SET status=?, state=?, updated_at=? WHERE id=?').run(
        match.status,
        JSON.stringify(state),
        Date.now(),
        match.id,
      );
    });

    const boardPayloadObj = battleshipMessage(match, state);
    let boardNote = '';
    let updatedPublic = false;
    if (match.message_id && i.channel?.messages?.fetch) {
      try {
        const publicMsg = await i.channel.messages.fetch(match.message_id);
        await publicMsg.edit(boardPayloadObj);
        updatedPublic = true;
      } catch {}
    }
    if (!updatedPublic) {
      try {
        if (i.channel?.send) {
          const reposted = await i.channel.send(boardPayloadObj);
          db.prepare('UPDATE boardgame_matches SET channel_id=?, message_id=? WHERE id=?').run(
            i.channel.id || match.channel_id,
            reposted.id,
            match.id,
          );
          updatedPublic = true;
        }
      } catch {}
    }
    if (!updatedPublic) {
      boardNote = `\nThe public board message could not be updated. Use \`/boardgame resume match-id:${match.id}\` to restore it.`;
    }

    const png = renderBattleshipPrivate(state, role);
    await i.reply({
      content: `${res.won ? `${entry}\nYou won the battle!${payoutNote(match.wager, state.settlement)}` : entry}${boardNote}`,
      files: [{ attachment: png, name: 'fleet.png', description: 'Updated Battleship fleet and radar' }],
      flags: MessageFlags.Ephemeral,
      allowedMentions: { parse: [] },
    });
    return true;
  }

  return false;
}

function startGame(kind) {
  return (i, context) => {
    const opponent = i.options.getUser('opponent');
    return createMatch(i, context.db, kind, opponent, 0);
  };
}

module.exports = {
  init,
  commands: [{ data, execute }],
  component,
  startGame,
  createEmptyConnect4,
  dropDisc,
  renderConnect4,
  generateFleet,
  createBattleshipState,
  parseCoordinate,
  fireBattleship,
  renderBattleshipPrivate,
  renderBattleshipStatus,
};

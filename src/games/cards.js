'use strict';

const { randomBytes, randomInt } = require('node:crypto');
const { createCanvas, PngFilter } = require('@napi-rs/canvas');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  MessageFlags,
  PermissionFlagsBits: P,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
} = require('discord.js');
const { fail } = require('../administration/common');
const economy = require('../engagement/store');

const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const UNO_COLORS = ['red', 'yellow', 'green', 'blue'];
const UNO_HEX = { red: '#e64751', yellow: '#ffc94c', green: '#16a365', blue: '#3678dc', wild: '#192338' };
const UNO_EMOJI = { red: '🟥', yellow: '🟨', green: '🟩', blue: '🟦', wild: '🃏' };

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_tables (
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

function buildShoe(decks = 4) {
  const cards = [];
  for (let d = 0; d < decks; d++) {
    for (const s of SUITS) {
      for (const r of RANKS) cards.push({ r, s });
    }
  }
  return shuffle(cards);
}

function handValue(cards) {
  let total = 0;
  let aces = 0;
  for (const c of cards) {
    if (c.r === 'A') {
      total += 11;
      aces += 1;
    } else if (['K', 'Q', 'J'].includes(c.r)) {
      total += 10;
    } else {
      total += Number(c.r);
    }
  }
  while (total > 21 && aces > 0) {
    total -= 10;
    aces -= 1;
  }
  return { total, soft: aces > 0, blackjack: cards.length === 2 && total === 21 };
}

function adjustCoins(db, guildId, userId, delta) {
  if (!delta) return { credited: 0, held: 0 };
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
  const bal = economy.member(db, guildId, userId).coins;
  if (delta < 0) {
    if (bal + delta < 0) fail(`You need at least ${Math.abs(delta)} server coins.`);
    db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(delta, guildId, userId);
    return { credited: delta, held: 0 };
  }
  const room = Math.max(0, economy.MAX - bal);
  const credited = Math.min(delta, room);
  const held = delta - credited;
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

function seatLabel(ctx, name, maxWidth) {
  const value = String(name || 'Player').replace(/\s+/gu, ' ').trim();
  if (ctx.measureText(value).width <= maxWidth) return value;
  const chars = Array.from(value);
  while (chars.length && ctx.measureText(chars.join('') + '…').width > maxWidth) chars.pop();
  return chars.join('') + '…';
}

function cardPanel(ctx, x, y, w, h, radius, fill, edge) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, radius);
  ctx.fillStyle = fill;
  ctx.fill();
  if (edge) {
    ctx.strokeStyle = edge;
    ctx.lineWidth = 1.5;
    ctx.stroke();
  }
}

// Draw suit shapes directly so cards stay legible without a particular symbol font.
function suitPip(ctx, x, y, suit, scale) {
  ctx.save();
  ctx.translate(x, y);
  ctx.scale(scale, scale);
  ctx.beginPath();
  if (suit === '♦') {
    ctx.moveTo(0, -15);
    ctx.lineTo(11, 0);
    ctx.lineTo(0, 15);
    ctx.lineTo(-11, 0);
  } else if (suit === '♣') {
    for (const [cx, cy] of [[0, -7], [-7, 3], [7, 3]]) {
      ctx.moveTo(cx + 7.5, cy);
      ctx.arc(cx, cy, 7.5, 0, Math.PI * 2);
    }
  } else {
    if (suit === '♠') ctx.scale(1, -1);
    ctx.moveTo(0, 14);
    ctx.bezierCurveTo(-4, 8, -15, 1, -14, -6);
    ctx.bezierCurveTo(-13, -15, -4, -15, 0, -8);
    ctx.bezierCurveTo(4, -15, 13, -15, 14, -6);
    ctx.bezierCurveTo(15, 1, 4, 8, 0, 14);
    if (suit === '♠') ctx.scale(1, -1);
  }
  ctx.closePath();
  ctx.fill();
  if (suit === '♠' || suit === '♣') {
    ctx.beginPath();
    ctx.moveTo(-1, 2);
    ctx.lineTo(1, 2);
    ctx.quadraticCurveTo(1, 11, 6, 15);
    ctx.lineTo(-6, 15);
    ctx.quadraticCurveTo(-1, 11, -1, 2);
    ctx.fill();
  }
  ctx.restore();
}

function drawPlayingCard(ctx, x, y, card, hidden = false) {
  ctx.save();
  ctx.translate(x, y);
  ctx.shadowColor = '#00171580';
  ctx.shadowBlur = 5;
  ctx.shadowOffsetY = 3;
  cardPanel(ctx, 0, 0, 66, 92, 8, '#fcfdff', '#d5dfec');
  ctx.shadowColor = 'transparent';
  if (hidden) {
    cardPanel(ctx, 4, 4, 58, 84, 6, '#204c8f');
    ctx.clip();
    ctx.strokeStyle = '#4b7cc2';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    for (let i = -80; i < 160; i += 12) {
      ctx.moveTo(0, i);
      ctx.lineTo(66, i + 66);
      ctx.moveTo(0, i);
      ctx.lineTo(66, i - 66);
    }
    ctx.stroke();
  } else {
    ctx.fillStyle = card.s === '♥' || card.s === '♦' ? '#c52441' : '#112035';
    ctx.font = 'bold 19px sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    suitPip(ctx, 33, 46, card.s, 1.06);
    for (let end = 0; end < 2; end++) {
      ctx.fillText(card.r, 13, 14, 23);
      suitPip(ctx, 13, 31, card.s, 0.45);
      ctx.translate(66, 92);
      ctx.rotate(Math.PI);
    }
  }
  ctx.restore();
}

function handTotal(cards) {
  const { total, soft } = handValue(cards);
  return `${soft ? 'Soft' : 'Hard'} ${total}`;
}

function renderBlackjackTable(state) {
  const width = 780;
  const canvas = createCanvas(width, 28 + (state.players.length + 1) * 118);
  const ctx = canvas.getContext('2d');
  const felt = ctx.createLinearGradient(0, 0, width, canvas.height);
  felt.addColorStop(0, '#106756');
  felt.addColorStop(1, '#06322f');
  ctx.fillStyle = '#071e23';
  ctx.fillRect(0, 0, width, canvas.height);
  cardPanel(ctx, 7, 7, width - 14, canvas.height - 14, 20, felt, '#d7ba78');
  ctx.textBaseline = 'middle';
  const reveal = state.phase === 'done';
  const outcomes = { WIN: '#75e8b3', BLACKJACK: '#ffdb78', PUSH: '#b5d9fc', BUST: '#ff9391', LOSE: '#ff9391' };

  function row(index, name, hand, total, status, bet, active) {
    const y = 18 + index * 118;
    cardPanel(ctx, 18, y, width - 36, 110, 14, active ? '#15574b' : '#062d30aa', active ? '#ffd578' : '#ffffff1c');
    ctx.textAlign = 'left';
    ctx.fillStyle = active ? '#ffe195' : '#f2fff9';
    ctx.font = 'bold 20px sans-serif';
    ctx.fillText(seatLabel(ctx, name, 170), 35, y + 33);
    ctx.font = '16px sans-serif';
    ctx.fillStyle = '#bee0d9';
    ctx.fillText(index ? (bet ? `Bet  ${bet} coins` : 'Free play') : 'Stands on 17', 35, y + 72, 170);
    const pitch = Math.min(75, 305 / Math.max(1, hand.length - 1));
    hand.forEach((card, i) => drawPlayingCard(ctx, 218 + Math.round(i * pitch), y + 9, card, index === 0 && !reveal && i > 0));
    ctx.textAlign = 'center';
    ctx.font = 'bold 22px sans-serif';
    ctx.fillStyle = '#effffb';
    ctx.fillText(total, 674, y + 33);
    cardPanel(ctx, 601, y + 57, 146, 33, 16, active ? '#ffdb78' : outcomes[status] || '#bedad6');
    ctx.fillStyle = '#0b3031';
    ctx.font = 'bold 15px sans-serif';
    ctx.fillText(status, 674, y + 74, 132);
  }

  const visible = state.dealer.slice(0, 1);
  const dealer = handValue(state.dealer);
  const dealerStatus = !reveal ? 'SHOWING' : dealer.blackjack ? 'BLACKJACK' :
    dealer.total > 21 ? 'BUST' : dealer.total < 17 ? 'NO DRAW' : 'STAND';
  row(0, 'Dealer', state.dealer, reveal ? handTotal(state.dealer) : `${handValue(visible).total} + ?`, dealerStatus);
  state.players.forEach((p, index) => {
    const active = state.phase === 'playing' && index === state.turn;
    const status = active ? 'TO PLAY' : p.outcome || (p.status === 'playing' ? 'WAITING' : p.status.toUpperCase());
    row(index + 1, p.name, p.hand, handTotal(p.hand), status, p.bet, active);
  });
  return canvas.toBuffer('image/png', { compressionLevel: 1, filters: PngFilter.None });
}

function advanceBlackjack(db, match, state) {
  while (state.turn < state.players.length && state.players[state.turn].status !== 'playing') {
    state.turn += 1;
  }
  if (state.turn < state.players.length) return;

  state.phase = 'done';
  const anyAlive = state.players.some((p) => p.status === 'stand' || p.status === 'blackjack');
  if (anyAlive) {
    while (handValue(state.dealer).total < 17) {
      state.dealer.push(state.shoe.pop());
    }
  }
  const dealerVal = handValue(state.dealer);

  for (const p of state.players) {
    const val = handValue(p.hand);
    let payout = 0;
    if (val.total > 21) {
      p.outcome = 'BUST';
    } else if (val.blackjack && !dealerVal.blackjack) {
      p.outcome = 'BLACKJACK';
      payout = p.bet + Math.floor(p.bet * 1.5);
    } else if (dealerVal.total > 21 || val.total > dealerVal.total) {
      p.outcome = 'WIN';
      payout = p.bet * 2;
    } else if (val.total === dealerVal.total && val.blackjack === dealerVal.blackjack) {
      p.outcome = 'PUSH';
      payout = p.bet;
    } else {
      p.outcome = 'LOSE';
    }
    p.payout = payout;
    if (payout > 0) adjustCoins(db, match.guild_id, p.id, payout);
  }
  match.status = 'done';
}

function blackjackPayload(match, state) {
  if (state.phase === 'lobby') {
    const seats = state.players.map((p, idx) => `${idx + 1}. <@${p.id}>${p.bet ? ` (${p.bet} coins)` : ''}`).join('\n');
    return {
      content: `**Blackjack** · ${state.players.length}/5 seats · ${state.baseBet ? `${state.baseBet} coins per seat` : 'Free play'}\n${seats}\nThe host can deal with 1–5 players.`,
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`zeta:cards:bjjoin:${match.id}`).setLabel('Join Table').setStyle(ButtonStyle.Primary).setDisabled(state.players.length >= 5),
          new ButtonBuilder().setCustomId(`zeta:cards:bjdeal:${match.id}`).setLabel('Deal Hand').setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(`zeta:cards:cancel:${match.id}`).setLabel('Cancel').setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { parse: [] },
    };
  }
  const png = renderBlackjackTable(state);
  const rows = [];
  let headline;
  if (state.phase === 'playing') {
    const active = state.players[state.turn];
    headline = `**Blackjack** · <@${active.id}> to play · **${handTotal(active.hand)}**\nHit for another card or stand to keep this total.`;
    if (active.hand.length === 2) {
      headline += active.bet ? ` Double down adds **${active.bet} coins** and draws one final card.` : ' Double down draws one final card.';
    }
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:cards:bjhit:${match.id}`).setLabel('Hit').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`zeta:cards:bjstand:${match.id}`).setLabel('Stand').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder()
          .setCustomId(`zeta:cards:bjdouble:${match.id}`)
          .setLabel('Double Down')
          .setStyle(ButtonStyle.Success)
          .setDisabled(active.hand.length !== 2),
      ),
    );
  } else {
    const summary = state.players
      .map((p) => `<@${p.id}> · **${p.outcome}** · ${handTotal(p.hand)}${p.payout ? ` · ${p.payout} coins returned` : ''}`)
      .join('\n');
    headline = `**Blackjack · Hand complete** · Dealer ${handTotal(state.dealer)}\n${summary}`;
  }
  return {
    content: headline,
    files: [{
      attachment: png, name: 'blackjack.png',
      description: [
        `Dealer · ${state.dealer.map((c, idx) => idx && state.phase !== 'done' ? 'hidden' : c.r + c.s).join(' ')}`,
        ...state.players.map((p) => `${p.name} · ${p.hand.map((c) => c.r + c.s).join(' ')} · ${handTotal(p.hand)}`),
      ].join('\n').slice(0, 1024),
    }],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

function buildUnoDeck() {
  const deck = [];
  let seq = 0;
  const push = (color, value) => deck.push({ id: `u${++seq}`, color, value });
  for (const color of UNO_COLORS) {
    push(color, '0');
    for (let copy = 0; copy < 2; copy++) {
      for (let n = 1; n <= 9; n++) push(color, String(n));
      for (const action of ['skip', 'reverse', '+2']) push(color, action);
    }
  }
  for (let i = 0; i < 4; i++) {
    push('wild', 'wild');
    push('wild', '+4');
  }
  return shuffle(deck);
}

function drawUnoCard(state) {
  if (!state.deck.length && state.discard.length > 1) {
    const top = state.discard.pop();
    state.deck = shuffle(state.discard);
    state.discard = [top];
  }
  return state.deck.pop() || null;
}

function canPlayUnoCard(card, topCard, activeColor) {
  if (!card) return false;
  if (card.color === 'wild') return true;
  return card.color === activeColor || card.value === topCard.value;
}

function unoCardLabel(card) {
  const names = { skip: 'Skip', reverse: 'Reverse', '+2': 'Draw +2', wild: 'Wild', '+4': 'Wild +4' };
  const val = names[card.value] || card.value;
  if (card.color === 'wild') return `${UNO_EMOJI.wild} ${val}`;
  return `${UNO_EMOJI[card.color]} ${card.color[0].toUpperCase() + card.color.slice(1)} ${val}`;
}

function drawDirection(ctx, x, y, clockwise) {
  ctx.save();
  ctx.translate(x, y);
  if (!clockwise) ctx.scale(-1, 1);
  ctx.beginPath();
  ctx.arc(0, 0, 10, 0.45, Math.PI * 1.92);
  ctx.strokeStyle = '#dbeafe';
  ctx.lineWidth = 3;
  ctx.stroke();
  ctx.beginPath();
  ctx.moveTo(4, -5);
  ctx.lineTo(14, -8);
  ctx.lineTo(12, 2);
  ctx.fillStyle = '#dbeafe';
  ctx.fill();
  ctx.restore();
}

function renderUnoTable(state) {
  const canvas = createCanvas(690, Math.max(326, 102 + state.players.length * 49));
  const ctx = canvas.getContext('2d');
  const color = UNO_HEX[state.activeColor] || UNO_HEX.wild;
  const background = ctx.createLinearGradient(0, 0, 460, canvas.height);
  background.addColorStop(0, color + '66');
  background.addColorStop(1, '#101b30');
  ctx.fillStyle = '#0c1528';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = background;
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.textBaseline = 'middle';
  ctx.textAlign = 'center';

  const top = state.discard.at(-1);
  const face = UNO_HEX[top.color] || UNO_HEX.wild;
  const symbol = top.value === 'reverse' ? 'Reverse' : top.value.toUpperCase();
  const y = Math.round(canvas.height / 2) - 101;
  ctx.save();
  ctx.shadowColor = '#03091ca0';
  ctx.shadowBlur = 14;
  ctx.shadowOffsetY = 7;
  cardPanel(ctx, 34, y, 154, 202, 17, '#f8fbff');
  ctx.restore();
  cardPanel(ctx, 40, y + 6, 142, 190, 12, face);
  ctx.beginPath();
  ctx.ellipse(111, y + 101, 58, 78, 0.54, 0, Math.PI * 2);
  ctx.fillStyle = '#fafcff';
  ctx.fill();
  ctx.fillStyle = top.color === 'yellow' ? '#815100' : face;
  ctx.font = symbol.length > 2 ? 'bold 28px sans-serif' : 'bold 56px sans-serif';
  ctx.fillText(symbol, 111, y + 103, 112);
  ctx.fillStyle = top.color === 'yellow' ? '#462f07' : '#ffffff';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText(symbol, 77, y + 25, 58);
  ctx.fillText(symbol, 145, y + 178, 58);
  ctx.fillStyle = '#ecf3ff';
  ctx.font = 'bold 15px sans-serif';
  ctx.fillText('TOP CARD', 111, y - 22);
  ctx.fillText(`Deck · ${state.deck.length}`, 111, y + 230);

  cardPanel(ctx, 222, 22, 182, 40, 20, color);
  ctx.fillStyle = state.activeColor === 'yellow' ? '#332100' : '#ffffff';
  ctx.font = 'bold 18px sans-serif';
  ctx.fillText(`Color · ${state.activeColor.toUpperCase()}`, 313, 43);
  drawDirection(ctx, 449, 42, state.dir === 1);
  ctx.textAlign = 'left';
  ctx.fillStyle = '#dbeafe';
  ctx.font = 'bold 16px sans-serif';
  ctx.fillText(state.dir === 1 ? 'Clockwise' : 'Counterclockwise', 475, 43);

  state.players.forEach((p, idx) => {
    const row = 81 + idx * 49;
    const active = state.phase === 'playing' && state.turn === idx;
    const winner = state.phase === 'done' && state.winner === p.id;
    const highlighted = active || winner;
    cardPanel(ctx, 222, row, 444, 42, 11, highlighted ? '#334869' : '#192a45', highlighted ? '#ffdb78' : null);
    ctx.fillStyle = '#f4f8ff';
    ctx.font = 'bold 17px sans-serif';
    ctx.textAlign = 'left';
    ctx.fillText(seatLabel(ctx, p.name, 205), 236, row + 22);
    const tag = winner ? 'WINNER' : active ? 'TO PLAY' : '';
    ctx.fillStyle = '#ffdf80';
    ctx.font = 'bold 14px sans-serif';
    ctx.fillText(tag, 453, row + 22);
    cardPanel(ctx, 527, row + 6, 126, 30, 15, p.hand.length === 1 ? '#ffdb78' : '#0d1c32');
    ctx.textAlign = 'center';
    ctx.fillStyle = p.hand.length === 1 ? '#31250a' : '#e1ecfc';
    ctx.fillText(p.hand.length === 1 ? '1 · UNO!' : `${p.hand.length} cards`, 590, row + 22);
  });
  return canvas.toBuffer('image/png', { compressionLevel: 1, filters: PngFilter.None });
}

function unoPayload(match, state) {
  if (state.phase === 'lobby') {
    const list = state.players.map((p, idx) => `${idx + 1}. <@${p.id}>`).join('\n');
    return {
      content: `**Multiplayer Uno** (${state.players.length}/${state.maxPlayers} players · min 2 to start)\n${list}`,
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`zeta:cards:unojoin:${match.id}`).setLabel('Join Uno').setStyle(ButtonStyle.Primary).setDisabled(state.players.length >= state.maxPlayers),
          new ButtonBuilder().setCustomId(`zeta:cards:unostart:${match.id}`).setLabel('Start Game').setStyle(ButtonStyle.Success).setDisabled(state.players.length < 2),
          new ButtonBuilder().setCustomId(`zeta:cards:cancel:${match.id}`).setLabel('Cancel').setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { parse: [] },
    };
  }
  const png = renderUnoTable(state);
  const rows = [];
  let headline;
  if (state.phase === 'done') {
    headline = `**Uno · <@${state.winner}> wins!** (+75 coins)\n${state.lastEvent || ''}`.trim();
  } else {
    const active = state.players[state.turn];
    const top = state.discard.at(-1);
    const matchValue = top.color === 'wild' ? '' : ', the card value';
    headline = `**Uno** · <@${active.id}> to play · ${unoCardLabel(top)} on top\nMatch **${state.activeColor.toUpperCase()}**${matchValue} or play a Wild.${state.lastEvent ? `\n${state.lastEvent}` : ''}`;
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:cards:unohand:${match.id}`).setLabel('My Hand & Play').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`zeta:cards:cancel:${match.id}`).setLabel('End Game').setStyle(ButtonStyle.Danger),
      ),
    );
  }
  return {
    content: headline,
    files: [{ attachment: png, name: 'uno.png', description: [state.dir === 1 ? 'Clockwise' : 'Counterclockwise', ...state.players.map((p) => `${p.name} · ${p.hand.length}`)].join(', ') }],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

function unoPrivateHandPayload(match, state, playerIdx) {
  const player = state.players[playerIdx];
  const top = state.discard[state.discard.length - 1];
  const isTurn = state.phase === 'playing' && state.turn === playerIdx;
  const matchHint = top.color === 'wild' ? state.activeColor.toUpperCase() : `${state.activeColor.toUpperCase()} or ${top.value.toUpperCase()}`;
  // Group identical cards for readability. The menu below still binds the physical card ID.
  const handLines = [];
  for (const color of [...UNO_COLORS, 'wild']) {
    const values = new Map();
    for (const card of player.hand) {
      if (card.color === color) values.set(card.value, (values.get(card.value) || 0) + 1);
    }
    if (!values.size) continue;
    const items = [...values].map(([value, count]) => {
      const label = value === 'wild' ? 'Wild' : value[0].toUpperCase() + value.slice(1);
      return label + (count > 1 ? ` ×${count}` : '');
    });
    handLines.push(`${UNO_EMOJI[color]} **${color[0].toUpperCase() + color.slice(1)}**  ${items.join(' · ')}`);
  }
  const components = [];
  const rev = state.rev || 0;
  let overflowNote = '';
  let prompt = `Waiting for <@${state.players[state.turn].id}>. Reopen **My Hand & Play** on your turn.`;

  if (isTurn) {
    const seenTypes = new Set();
    const playable = [];
    for (let idx = 0; idx < player.hand.length; idx++) {
      const card = player.hand[idx];
      if (!canPlayUnoCard(card, top, state.activeColor)) continue;
      const typeKey = `${card.color}:${card.value}`;
      if (seenTypes.has(typeKey)) continue;
      seenTypes.add(typeKey);
      playable.push({ card, idx });
    }
    if (playable.length > 25) {
      overflowNote = `\nShowing first 25 of ${playable.length} playable card types.`;
    }
    prompt = playable.length
      ? '**Your turn** · Choose a match below. Drawing ends your turn.'
      : '**Your turn** · No matching cards. Draw one to pass.';
    if (playable.length) {
      const menu = new StringSelectMenuBuilder()
        .setCustomId(`zeta:cards:unoplay:${match.id}:${rev}`)
        .setPlaceholder(`Play a match · ${matchHint} · Wilds allowed`)
        .addOptions(
          playable.slice(0, 25).map(({ card, idx }) => ({
            label: unoCardLabel(card).slice(0, 100),
            description: card.color === 'wild' ? 'Choose the next color' :
              card.color === state.activeColor ? 'Matches the active color' : 'Matches the top card value',
            value: card.id ? `id:${card.id}` : `idx:${idx}`,
          })),
        );
      components.push(new ActionRowBuilder().addComponents(menu));
    }
    components.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:cards:unodraw:${match.id}:${rev}`).setLabel('Draw & pass').setStyle(playable.length ? ButtonStyle.Secondary : ButtonStyle.Primary),
      ),
    );
  }

  return {
    content: [
      `**Your Uno hand** · ${player.hand.length} ${player.hand.length === 1 ? 'card' : 'cards'}`,
      `Top · ${unoCardLabel(top)}   ·   Active color **${state.activeColor.toUpperCase()}**`,
      '',
      ...handLines,
      '',
      prompt + overflowNote,
    ].join('\n'),
    components,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  };
}

function findUnoCardIndex(hand, ref) {
  if (typeof ref === 'string' && ref.startsWith('id:')) {
    const targetId = ref.slice(3);
    return hand.findIndex((c) => c.id === targetId);
  }
  if (typeof ref === 'string' && ref.startsWith('idx:')) {
    const idx = Number(ref.slice(4));
    return Number.isInteger(idx) && idx >= 0 && idx < hand.length ? idx : -1;
  }
  const idx = Number(ref);
  return Number.isInteger(idx) && idx >= 0 && idx < hand.length ? idx : -1;
}

function applyUnoPlay(db, match, state, playerIdx, cardIdx, chosenColor) {
  const player = state.players[playerIdx];
  const top = state.discard[state.discard.length - 1];
  const card = player.hand[cardIdx];
  if (!card || !canPlayUnoCard(card, top, state.activeColor)) fail('That card cannot be played right now.');
  if (card.color === 'wild' && !UNO_COLORS.includes(chosenColor)) fail('Choose a color for your Wild card.');

  player.hand.splice(cardIdx, 1);
  state.discard.push(card);
  state.activeColor = card.color === 'wild' ? chosenColor : card.color;

  if (player.hand.length === 0) {
    state.phase = 'done';
    state.winner = player.id;
    state.lastEvent = `<@${player.id}> played ${unoCardLabel(card)} and emptied their hand!`;
    match.status = 'done';
    adjustCoins(db, match.guild_id, player.id, 75);
    return;
  }

  const count = state.players.length;
  let step = 1;
  let extra = '';
  if (card.value === 'reverse') {
    if (count === 2) step = 2;
    else state.dir *= -1;
    extra = count === 2 ? ' (play again)' : ' (direction reversed)';
  } else if (card.value === 'skip') {
    step = 2;
    extra = ' (next player skipped)';
  } else if (card.value === '+2' || card.value === '+4') {
    const drawCount = card.value === '+4' ? 4 : 2;
    const victimIdx = (state.turn + state.dir + count) % count;
    for (let k = 0; k < drawCount; k++) {
      const drawn = drawUnoCard(state);
      if (drawn) state.players[victimIdx].hand.push(drawn);
    }
    step = 2;
    extra = ` (<@${state.players[victimIdx].id}> drew ${drawCount} & skipped)`;
  }

  const unoNote = player.hand.length === 1 ? ' **UNO!**' : '';
  state.lastEvent = `<@${player.id}> played ${unoCardLabel(card)}${extra}.${unoNote}`;
  state.turn = (state.turn + state.dir * step + count * 2) % count;
}

const data = new SlashCommandBuilder()
  .setName('cards')
  .setDescription('Play multiplayer Blackjack or Uno with private hands')
  .setDMPermission(false)
  .addSubcommand((s) =>
    s
      .setName('blackjack')
      .setDescription('Open a multiplayer Blackjack table (1–5 players)')
      .addIntegerOption((o) => o.setName('bet').setDescription('Optional server-coin bet per player (0–25000)').setMinValue(0).setMaxValue(25000)),
  )
  .addSubcommand((s) =>
    s
      .setName('uno')
      .setDescription('Open a multiplayer Uno table with private hands (2–6 players)')
      .addIntegerOption((o) => o.setName('max-players').setDescription('Maximum players (2–6, default 6)').setMinValue(2).setMaxValue(6)),
  )
  .addSubcommand((s) =>
    s
      .setName('resume')
      .setDescription('Repost an active Blackjack or Uno table if its message failed or was deleted')
      .addStringOption((o) => o.setName('table-id').setDescription('Optional table ID')),
  );

async function openTable(i, db, kind, opts = {}) {
  const canSend =
    i.channel?.isSendable?.() &&
    i.channel.permissionsFor?.(i.member)?.has([P.ViewChannel, P.SendMessages]) &&
    i.channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.AttachFiles]);
  if (!canSend) fail('You and Zetacord need permission to post images in this channel.');

  const id = randomBytes(6).toString('hex');
  const hostName = i.member?.displayName || i.user.username;
  let state;

  if (kind === 'blackjack') {
    const bet = opts.bet ?? 0;
    economy.transaction(db, () => {
      if (bet > 0) adjustCoins(db, i.guildId, i.user.id, -bet);
      state = {
        phase: 'lobby',
        baseBet: bet,
        shoe: [],
        dealer: [],
        players: [{ id: i.user.id, name: hostName, bet, hand: [], status: 'playing', outcome: null, payout: 0 }],
        turn: 0,
      };
      db.prepare(`
        INSERT INTO card_tables(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
        VALUES(?,?,?,?,?,?,?,?,?)
      `).run(id, i.guildId, i.channelId, null, 'blackjack', i.user.id, 'lobby', JSON.stringify(state), Date.now());
    });
  } else {
    const maxPlayers = opts.maxPlayers ?? 6;
    state = {
      phase: 'lobby',
      maxPlayers,
      deck: [],
      discard: [],
      activeColor: 'red',
      dir: 1,
      turn: 0,
      winner: null,
      lastEvent: null,
      players: [{ id: i.user.id, name: hostName, hand: [] }],
    };
    db.prepare(`
      INSERT INTO card_tables(id,guild_id,channel_id,message_id,kind,host_id,status,state,updated_at)
      VALUES(?,?,?,?,?,?,?,?,?)
    `).run(id, i.guildId, i.channelId, null, 'uno', i.user.id, 'lobby', JSON.stringify(state), Date.now());
  }

  const match = { id, guild_id: i.guildId, channel_id: i.channelId, kind, host_id: i.user.id, status: 'lobby' };
  const payload = kind === 'blackjack' ? blackjackPayload(match, state) : unoPayload(match, state);
  let sent;
  try {
    sent = await i.channel.send(payload);
  } catch (error) {
    economy.transaction(db, () => {
      const row = db.prepare('SELECT status FROM card_tables WHERE id=?').get(id);
      if (row && row.status !== 'done') {
        if (kind === 'blackjack' && state.baseBet > 0) adjustCoins(db, i.guildId, i.user.id, state.baseBet);
        db.prepare('DELETE FROM card_tables WHERE id=?').run(id);
      }
    });
    throw error;
  }
  db.prepare('UPDATE card_tables SET message_id=? WHERE id=?').run(sent.id, id);
  return i.reply({
    content: `${kind === 'blackjack' ? 'Blackjack' : 'Uno'} table opened in <#${i.channelId}>.`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function execute(i, { db }) {
  const sub = i.options.getSubcommand();
  if (sub === 'blackjack') return openTable(i, db, 'blackjack', { bet: i.options.getInteger('bet') ?? 0 });
  if (sub === 'uno') return openTable(i, db, 'uno', { maxPlayers: i.options.getInteger('max-players') ?? 6 });
  if (sub === 'resume') {
    const canSend =
      i.channel?.isSendable?.() &&
      i.channel.permissionsFor?.(i.member)?.has([P.ViewChannel, P.SendMessages]) &&
      i.channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.AttachFiles]);
    if (!canSend) fail('You and Zetacord need permission to post images in this channel.');
    const tableId = i.options.getString('table-id')?.trim();
    const candidates = tableId
      ? [db.prepare('SELECT * FROM card_tables WHERE id=? AND guild_id=?').get(tableId, i.guildId)].filter(Boolean)
      : db
          .prepare("SELECT * FROM card_tables WHERE guild_id=? AND status IN ('lobby','active') ORDER BY updated_at DESC LIMIT 20")
          .all(i.guildId);
    const match = candidates.find((row) => {
      const st = JSON.parse(row.state);
      return row.host_id === i.user.id || st.players?.some((p) => p.id === i.user.id);
    });
    if (!match) fail('No matching Blackjack or Uno table found for you.');
    const state = JSON.parse(match.state);
    const payload = match.kind === 'blackjack' ? blackjackPayload(match, state) : unoPayload(match, state);
    const sent = await i.channel.send(payload);
    if (sent?.id) {
      db.prepare('UPDATE card_tables SET channel_id=?, message_id=?, updated_at=? WHERE id=?').run(
        i.channel.id || match.channel_id,
        sent.id,
        Date.now(),
        match.id,
      );
    }
    return i.reply({
      content: `Restored ${match.kind === 'blackjack' ? 'Blackjack' : 'Uno'} table \`${match.id}\` in <#${i.channelId}>.`,
      flags: MessageFlags.Ephemeral,
    });
  }
}

async function editPublicTable(i, db, match, payload) {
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
        db.prepare('UPDATE card_tables SET channel_id=?, message_id=? WHERE id=?').run(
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

async function deliverPublicTable(i, db, match, payload) {
  try {
    await i.update(payload);
    return true;
  } catch {
    const recovered = await editPublicTable(i, db, match, payload);
    const msg = recovered
      ? 'Action saved and the table message was refreshed.'
      : `Action saved, but the table message could not be updated. Run \`/cards resume table-id:${match.id}\` to restore it.`;
    await i.reply?.({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
    return recovered;
  }
}

async function component(i, { db }) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:cards:')) return false;
  const [, , action, tableId, extra, extra2, extra3] = i.customId.split(':');
  const match = db.prepare('SELECT * FROM card_tables WHERE id=? AND guild_id=?').get(tableId, i.guildId);
  if (!match) {
    await i.reply({ content: 'This card table no longer exists.', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (match.status === 'done') {
    await i.reply({ content: 'This card table has already ended.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const state = JSON.parse(match.state);
  const isHost = i.user.id === match.host_id || i.memberPermissions?.has(P.ManageGuild);

  if (action === 'cancel') {
    if (!isHost) fail('Only the table host or a server manager can end this table.');
    if (match.kind === 'blackjack' && state.phase !== 'lobby') {
      fail('Cannot cancel a Blackjack hand once dealt. Finish the active hand.');
    }
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status, state FROM card_tables WHERE id=?').get(match.id);
      if (!fresh || fresh.status === 'done') fail('This card table has already ended.');
      const curState = JSON.parse(fresh.state);
      if (match.kind === 'blackjack' && curState.phase !== 'lobby') {
        fail('Cannot cancel a Blackjack hand once dealt. Finish the active hand.');
      }
      curState.phase = 'done';
      const updated = db
        .prepare("UPDATE card_tables SET status='done', state=?, updated_at=? WHERE id=? AND status<>'done'")
        .run(JSON.stringify(curState), Date.now(), match.id);
      if (updated.changes !== 1) fail('This card table has already ended.');
      if (match.kind === 'blackjack') {
        for (const p of curState.players) {
          if (p.bet > 0) adjustCoins(db, match.guild_id, p.id, p.bet);
        }
      }
    });
    await deliverPublicTable(i, db, match, { content: 'Card table closed.', embeds: [], files: [], components: [], allowedMentions: { parse: [] } });
    return true;
  }

  if (match.kind === 'blackjack') {
    if (action === 'bjjoin') {
      if (state.phase !== 'lobby') fail('This hand has already started.');
      if (state.players.some((p) => p.id === i.user.id)) fail('You are already seated at this table.');
      if (state.players.length >= 5) fail('This Blackjack table is full (5 players).');
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status FROM card_tables WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'lobby') fail('This hand is no longer accepting players.');
        if (state.baseBet > 0) adjustCoins(db, match.guild_id, i.user.id, -state.baseBet);
        state.players.push({
          id: i.user.id,
          name: i.member?.displayName || i.user.username,
          bet: state.baseBet,
          hand: [],
          status: 'playing',
          outcome: null,
          payout: 0,
        });
        const res = db.prepare("UPDATE card_tables SET state=?, updated_at=? WHERE id=? AND status='lobby'").run(JSON.stringify(state), Date.now(), match.id);
        if (res.changes !== 1) fail('This hand is no longer accepting players.');
      });
      await deliverPublicTable(i, db, match, blackjackPayload(match, state));
      return true;
    }

    if (action === 'bjdeal') {
      if (!isHost) fail('Only the table host can deal the hand.');
      if (state.phase !== 'lobby') fail('This hand has already been dealt.');
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status FROM card_tables WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'lobby') fail('This table is no longer in lobby.');
        state.shoe = buildShoe(4);
        state.dealer = [state.shoe.pop(), state.shoe.pop()];
        for (const p of state.players) {
          p.hand = [state.shoe.pop(), state.shoe.pop()];
          const val = handValue(p.hand);
          p.status = val.blackjack ? 'blackjack' : 'playing';
        }
        state.phase = 'playing';
        state.turn = 0;
        match.status = 'active';
        advanceBlackjack(db, match, state);
        const res = db
          .prepare("UPDATE card_tables SET status=?, state=?, updated_at=? WHERE id=? AND status='lobby'")
          .run(match.status, JSON.stringify(state), Date.now(), match.id);
        if (res.changes !== 1) fail('This table is no longer in lobby.');
      });
      await deliverPublicTable(i, db, match, blackjackPayload(match, state));
      return true;
    }

    if (['bjhit', 'bjstand', 'bjdouble'].includes(action)) {
      if (state.phase !== 'playing') fail('This hand is already complete.');
      const active = state.players[state.turn];
      if (!active || active.id !== i.user.id) fail('Wait for your turn.');
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status FROM card_tables WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'active') fail('This hand is already complete.');
        if (action === 'bjhit') {
          active.hand.push(state.shoe.pop());
          const val = handValue(active.hand);
          if (val.total > 21) active.status = 'bust';
          else if (val.total === 21) active.status = 'stand';
        } else if (action === 'bjstand') {
          active.status = 'stand';
        } else if (action === 'bjdouble') {
          if (active.hand.length !== 2) fail('You can only double down on your opening two cards.');
          if (active.bet > 0) {
            adjustCoins(db, match.guild_id, active.id, -active.bet);
            active.bet *= 2;
          }
          active.hand.push(state.shoe.pop());
          active.status = handValue(active.hand).total > 21 ? 'bust' : 'stand';
        }
        advanceBlackjack(db, match, state);
        const res = db.prepare("UPDATE card_tables SET status=?, state=?, updated_at=? WHERE id=? AND status='active'").run(
          match.status,
          JSON.stringify(state),
          Date.now(),
          match.id,
        );
        if (res.changes !== 1) fail('This hand is already complete.');
      });
      await deliverPublicTable(i, db, match, blackjackPayload(match, state));
      return true;
    }
  }

  if (match.kind === 'uno') {
    if (action === 'unojoin') {
      if (state.phase !== 'lobby') fail('This Uno game has already started.');
      if (state.players.some((p) => p.id === i.user.id)) fail('You already joined this Uno table.');
      if (state.players.length >= state.maxPlayers) fail('This Uno table is full.');
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status, state FROM card_tables WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'lobby') fail('This Uno game is no longer accepting players.');
        const curState = JSON.parse(fresh.state);
        if (curState.players.some((p) => p.id === i.user.id)) fail('You already joined this Uno table.');
        if (curState.players.length >= curState.maxPlayers) fail('This Uno table is full.');
        curState.players.push({ id: i.user.id, name: i.member?.displayName || i.user.username, hand: [] });
        const res = db
          .prepare("UPDATE card_tables SET state=?, updated_at=? WHERE id=? AND status='lobby'")
          .run(JSON.stringify(curState), Date.now(), match.id);
        if (res.changes !== 1) fail('This Uno game is no longer accepting players.');
        Object.assign(state, curState);
      });
      await deliverPublicTable(i, db, match, unoPayload(match, state));
      return true;
    }

    if (action === 'unostart') {
      if (!isHost) fail('Only the host can start the Uno game.');
      if (state.phase !== 'lobby') fail('This Uno game has already started.');
      if (state.players.length < 2) fail('At least 2 players are needed to play Uno.');
      economy.transaction(db, () => {
        const fresh = db.prepare('SELECT status, state FROM card_tables WHERE id=?').get(match.id);
        if (!fresh || fresh.status !== 'lobby') fail('This Uno game is no longer in lobby.');
        const curState = JSON.parse(fresh.state);
        if (curState.players.length < 2) fail('At least 2 players are needed to play Uno.');
        curState.deck = buildUnoDeck();
        for (const p of curState.players) {
          p.hand = [];
          for (let k = 0; k < 7; k++) p.hand.push(curState.deck.pop());
        }
        let first = curState.deck.pop();
        while (first.color === 'wild' || ['skip', 'reverse', '+2'].includes(first.value)) {
          curState.deck.unshift(first);
          first = curState.deck.pop();
        }
        curState.discard = [first];
        curState.activeColor = first.color;
        curState.phase = 'playing';
        curState.turn = 0;
        curState.rev = (curState.rev || 0) + 1;
        const res = db
          .prepare("UPDATE card_tables SET status='active', state=?, updated_at=? WHERE id=? AND status='lobby'")
          .run(JSON.stringify(curState), Date.now(), match.id);
        if (res.changes !== 1) fail('This Uno game is no longer in lobby.');
        match.status = 'active';
        Object.assign(state, curState);
      });
      await deliverPublicTable(i, db, match, unoPayload(match, state));
      return true;
    }

    const playerIdx = state.players.findIndex((p) => p.id === i.user.id);
    if (playerIdx === -1) fail('Only players seated in this Uno game can view hands or play.');
    if (state.phase !== 'playing') fail('This Uno game is not active.');

    if (action === 'unohand') {
      await i.reply(unoPrivateHandPayload(match, state, playerIdx));
      return true;
    }

    if (state.turn !== playerIdx) fail('It is not your turn yet.');

    if (action === 'unodraw') {
      if (extra !== undefined && Number(extra) !== (state.rev || 0)) {
        fail('This hand view is out of date. Click **My Hand & Play** again.');
      }
      const drawn = drawUnoCard(state);
      if (drawn) state.players[playerIdx].hand.push(drawn);
      const count = state.players.length;
      state.rev = (state.rev || 0) + 1;
      state.lastEvent = `<@${i.user.id}> drew a card.`;
      state.turn = (state.turn + state.dir + count) % count;
      db.prepare("UPDATE card_tables SET state=?, updated_at=? WHERE id=? AND status='active'").run(JSON.stringify(state), Date.now(), match.id);
      const synced = await editPublicTable(i, db, match, unoPayload(match, state));
      await i.update({
        content: `You drew ${drawn ? unoCardLabel(drawn) : 'nothing (deck empty)'}. Your turn ended.${synced ? '' : ' (Public table could not be updated.)'}`,
        components: [],
      });
      return true;
    }

    if (action === 'unoplay' && i.isStringSelectMenu?.()) {
      if (extra !== undefined && Number(extra) !== (state.rev || 0)) {
        fail('This hand view is out of date. Click **My Hand & Play** again.');
      }
      const cardRef = i.values[0];
      const cardIdx = findUnoCardIndex(state.players[playerIdx].hand, cardRef);
      const card = cardIdx !== -1 ? state.players[playerIdx].hand[cardIdx] : null;
      if (!card) fail('That card is no longer in your hand.');
      if (card.color === 'wild') {
        const refToken = card.id ? `id:${card.id}` : `idx:${cardIdx}`;
        await i.update({
          content: `${unoCardLabel(card)} · **Choose the next color**\nSelecting a color plays this card.`,
          components: [
            new ActionRowBuilder().addComponents(
              ...UNO_COLORS.map((col) =>
                new ButtonBuilder()
                  .setCustomId(`zeta:cards:unocolor:${match.id}:${state.rev || 0}:${refToken}:${col}`)
                  .setLabel(col[0].toUpperCase() + col.slice(1))
                  .setEmoji(UNO_EMOJI[col])
                  .setStyle(ButtonStyle.Primary),
              ),
            ),
          ],
        });
        return true;
      }
      economy.transaction(db, () => {
        state.rev = (state.rev || 0) + 1;
        applyUnoPlay(db, match, state, playerIdx, cardIdx, null);
        db.prepare("UPDATE card_tables SET status=?, state=?, updated_at=? WHERE id=? AND status='active'").run(
          match.status,
          JSON.stringify(state),
          Date.now(),
          match.id,
        );
      });
      const synced = await editPublicTable(i, db, match, unoPayload(match, state));
      await i.update({
        content: `Played ${unoCardLabel(card)}.${state.phase === 'playing' && state.turn === playerIdx ? ' Play again with **My Hand & Play**.' : ''}${synced ? '' : ' Restore the table with \`/cards resume\`.'}`,
        components: [],
      });
      return true;
    }

    if (action === 'unocolor') {
      const parts = i.customId.split(':');
      const expectedRev = parts.length >= 7 ? Number(parts[4]) : null;
      const cardRef = parts.length >= 7 ? `${parts[5]}:${parts[6]}` : extra;
      const chosenColor = parts.length >= 7 ? parts[7] : extra2;
      if (expectedRev !== null && expectedRev !== (state.rev || 0)) {
        fail('Your hand changed before choosing a color. Click **My Hand & Play** again.');
      }
      const cardIdx = findUnoCardIndex(state.players[playerIdx].hand, cardRef);
      const card = cardIdx !== -1 ? state.players[playerIdx].hand[cardIdx] : null;
      if (!card || card.color !== 'wild') {
        fail('That Wild card is no longer available. Click **My Hand & Play** again.');
      }
      economy.transaction(db, () => {
        state.rev = (state.rev || 0) + 1;
        applyUnoPlay(db, match, state, playerIdx, cardIdx, chosenColor);
        db.prepare("UPDATE card_tables SET status=?, state=?, updated_at=? WHERE id=? AND status='active'").run(
          match.status,
          JSON.stringify(state),
          Date.now(),
          match.id,
        );
      });
      const synced = await editPublicTable(i, db, match, unoPayload(match, state));
      await i.update({
        content: `Played ${unoCardLabel(card)} · Color **${chosenColor.toUpperCase()}**.${state.phase === 'playing' && state.turn === playerIdx ? ' Play again with **My Hand & Play**.' : ''}${synced ? '' : ' Restore the table with \`/cards resume\`.'}`,
        components: [],
      });
      return true;
    }
  }

  return false;
}

function startGame(kind) {
  return (i, context) => openTable(i, context.db, kind, {});
}

module.exports = {
  init,
  commands: [{ data, execute }],
  component,
  startGame,
  buildShoe,
  handValue,
  renderBlackjackTable,
  drawPlayingCard,
  cardPanel,
  seatLabel,
  buildUnoDeck,
  canPlayUnoCard,
  applyUnoPlay,
  renderUnoTable,
};

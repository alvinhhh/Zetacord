'use strict';

const { randomBytes, randomInt } = require('node:crypto');
const { surface, png } = require('../drawing');
const {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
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
const { cardPanel, drawPlayingCard, seatLabel } = require('./cards');

const SUITS = ['♠', '♥', '♦', '♣'];
const VALUES = [2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14];
const LABEL = { 11: 'J', 12: 'Q', 13: 'K', 14: 'A' };
const CATEGORY_NAMES = [
  'High Card',
  'One Pair',
  'Two Pair',
  'Three of a Kind',
  'Straight',
  'Flush',
  'Full House',
  'Four of a Kind',
  'Straight Flush',
];

function init(db) {
  economy.init(db);
  db.exec(`
    CREATE TABLE IF NOT EXISTS poker_tables (
      id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      message_id TEXT,
      host_id TEXT NOT NULL,
      status TEXT NOT NULL,
      state TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS poker_live_matches ON poker_tables(guild_id,updated_at DESC) WHERE status IN ('lobby','active');
    CREATE TABLE IF NOT EXISTS boardgame_claims (
      guild_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      amount INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, user_id)
    ) STRICT;
  `);
}

function cardText(c) {
  return `${LABEL[c.v] || c.v}${c.s}`;
}

function makeDeck() {
  const deck = [];
  for (const s of SUITS) {
    for (const v of VALUES) deck.push({ v, s });
  }
  for (let i = deck.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [deck[i], deck[j]] = [deck[j], deck[i]];
  }
  return deck;
}

function compareRanks(a, b) {
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const diff = (a[i] || 0) - (b[i] || 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function evaluateFive(five) {
  const vals = five.map((c) => c.v).sort((a, b) => b - a);
  const flush = five.every((c) => c.s === five[0].s);
  const unique = [...new Set(vals)];
  let straightHigh = 0;
  if (unique.length === 5) {
    if (unique[0] - unique[4] === 4) straightHigh = unique[0];
    else if (unique[0] === 14 && unique[1] === 5 && unique[2] === 4 && unique[3] === 3 && unique[4] === 2) {
      straightHigh = 5;
    }
  }
  if (flush && straightHigh) return [8, straightHigh];

  const freq = new Map();
  for (const v of vals) freq.set(v, (freq.get(v) || 0) + 1);
  const groups = [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0] - a[0]);

  if (groups[0][1] === 4) return [7, groups[0][0], groups[1][0]];
  if (groups[0][1] === 3 && groups[1][1] === 2) return [6, groups[0][0], groups[1][0]];
  if (flush) return [5, ...vals];
  if (straightHigh) return [4, straightHigh];
  if (groups[0][1] === 3) return [3, groups[0][0], groups[1][0], groups[2][0]];
  if (groups[0][1] === 2 && groups[1][1] === 2) return [2, groups[0][0], groups[1][0], groups[2][0]];
  if (groups[0][1] === 2) return [1, groups[0][0], groups[1][0], groups[2][0], groups[3][0]];
  return [0, ...vals];
}

function evaluateHand(cards) {
  if (cards.length < 5) {
    const vals = cards.map((c) => c.v).sort((a, b) => b - a);
    if (vals.length >= 2 && vals[0] === vals[1]) return { rank: [1, vals[0]], name: 'One Pair' };
    return { rank: [0, ...vals], name: 'High Card' };
  }
  let best = null;
  const n = cards.length;
  for (let a = 0; a < n - 4; a++) {
    for (let b = a + 1; b < n - 3; b++) {
      for (let c = b + 1; c < n - 2; c++) {
        for (let d = c + 1; d < n - 1; d++) {
          for (let e = d + 1; e < n; e++) {
            const rank = evaluateFive([cards[a], cards[b], cards[c], cards[d], cards[e]]);
            if (!best || compareRanks(rank, best) > 0) best = rank;
          }
        }
      }
    }
  }
  const name = best[0] === 8 && best[1] === 14 ? 'Royal Flush' : CATEGORY_NAMES[best[0]];
  return { rank: best, name };
}

function settlePots(players, community, dealerIdx = 0) {
  const contenders = players.filter((p) => !p.folded && p.inHand);
  if (contenders.length === 1) {
    const total = players.reduce((sum, p) => sum + p.committed, 0);
    contenders[0].chips += total;
    return [{ winners: [contenders[0].id], amount: total, handName: 'Opponents folded' }];
  }

  const evals = new Map();
  for (const p of contenders) {
    evals.set(p.id, evaluateHand([...p.hole, ...community]));
  }

  const n = players.length || 1;
  const seatOrder = (p) => {
    const idx = players.indexOf(p);
    return (idx - dealerIdx - 1 + n * 2) % n;
  };

  const levels = [...new Set(players.filter((p) => p.committed > 0).map((p) => p.committed))].sort((a, b) => a - b);
  let prev = 0;
  const payouts = [];
  for (const lvl of levels) {
    let potAmount = 0;
    for (const p of players) {
      if (p.committed > prev) potAmount += Math.min(p.committed, lvl) - prev;
    }
    prev = lvl;
    if (potAmount <= 0) continue;
    const eligible = contenders.filter((p) => p.committed >= lvl);
    if (!eligible.length) continue;

    let bestRank = null;
    let winners = [];
    for (const p of eligible) {
      const r = evals.get(p.id).rank;
      if (!bestRank || compareRanks(r, bestRank) > 0) {
        bestRank = r;
        winners = [p];
      } else if (compareRanks(r, bestRank) === 0) {
        winners.push(p);
      }
    }
    winners.sort((a, b) => seatOrder(a) - seatOrder(b));
    const share = Math.floor(potAmount / winners.length);
    let rem = potAmount - share * winners.length;
    for (const w of winners) {
      const gain = share + (rem > 0 ? 1 : 0);
      if (rem > 0) rem -= 1;
      w.chips += gain;
    }
    payouts.push({
      winners: winners.map((w) => w.id),
      amount: potAmount,
      handName: evals.get(winners[0].id).name,
    });
  }
  return payouts;
}

function handLabel(hole, community) {
  const { name, rank } = evaluateHand([...hole, ...community]);
  const high = LABEL[rank[1]] || rank[1];
  if (name === 'Royal Flush') return name;
  if (rank[0] === 6 || rank[0] === 2) return `${name} · ${high} / ${LABEL[rank[2]] || rank[2]}`;
  return `${name} · ${high}`;
}

function renderPokerTable(state) {
  const width = 812;
  const height = 228 + Math.max(2, state.players.length) * 54;
  const canvas = surface(width, height);
  const ctx = canvas.getContext('2d');
  const pot = state.players.reduce((s, p) => s + p.committed, 0);
  const showdown = state.phase === 'showdown';
  const contested = showdown && state.players.filter((p) => p.inHand && !p.folded).length > 1;
  const felt = ctx.createRadialGradient(406, 154, 20, 406, 154, 510);
  felt.addColorStop(0, '#127760');
  felt.addColorStop(1, '#053832');
  ctx.fillStyle = '#0b1921';
  ctx.fillRect(0, 0, width, height);
  cardPanel(ctx, 6, 6, width - 12, height - 12, 35, '#23303c', '#465969');
  cardPanel(ctx, 15, 15, width - 30, height - 30, 27, felt, '#d7b877');
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  function badge(x, y, w, label, fill, ink, size = 15) {
    cardPanel(ctx, x, y, w, 30, 15, fill);
    ctx.font = `bold ${size}px sans-serif`;
    ctx.fillStyle = ink;
    ctx.fillText(label, x + w / 2, y + 16, w - 16);
  }

  badge(39, 32, 207, `${state.handNumber ? `#${state.handNumber} · ` : ''}${state.street.toUpperCase()}`, '#07322e', '#dbfcf3', 16);
  badge(274, 32, 264, `${showdown ? 'Pot paid' : 'Pot'}  ${pot.toLocaleString('en-US')}`, '#f8d78f', '#122b2d', 18);
  badge(566, 32, 207, state.sb ? `Blinds  ${state.sb} / ${state.sb * 2}` : 'Texas Hold’em', '#07322e', '#dbfcf3', 16);
  for (let i = 0; i < 5; i++) {
    const x = 213 + i * 80;
    const card = state.community[i];
    if (card) drawPlayingCard(ctx, x, 83, { r: LABEL[card.v] || String(card.v), s: card.s });
    else cardPanel(ctx, x, 83, 66, 92, 8, '#062e2d55', '#85cdb78c');
  }

  state.players.forEach((p, idx) => {
    const y = 193 + idx * 54;
    const active = state.phase === 'playing' && state.turn === idx;
    const muted = !p.inHand || p.folded;
    const ink = muted ? '#a9bfbd' : '#f3fffb';
    ctx.save();
    if (active) {
      ctx.shadowColor = '#ffd57a99';
      ctx.shadowBlur = 12;
    }
    cardPanel(ctx, 32, y, 748, 46, 12, active ? '#26574b' : '#092f31dd', active ? '#ffda85' : '#cdfff71a');
    ctx.restore();
    if (idx === state.dealer) {
      ctx.beginPath();
      ctx.arc(59, y + 23, 15, 0, Math.PI * 2);
      ctx.fillStyle = '#effaff';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = '#83b8bf';
      ctx.stroke();
    }
    ctx.font = 'bold 16px sans-serif';
    ctx.fillStyle = idx === state.dealer ? '#0e3030' : '#a0c7c3';
    ctx.fillText(idx === state.dealer ? 'D' : String(idx + 1), 59, y + 24);
    ctx.textAlign = 'left';
    ctx.font = 'bold 18px sans-serif';
    ctx.fillStyle = active ? '#ffdd90' : ink;
    ctx.fillText(seatLabel(ctx, p.name, 175), 85, y + 24);
    ctx.textAlign = 'center';
    badge(266, y + 8, 140, `Stack  ${p.chips}`, '#071f26', ink);
    if (contested && !muted && p.hole?.length === 2) {
      badge(420, y + 8, 110, p.hole.map(cardText).join('  '), '#f0f7ff', '#142237', 17);
      ctx.fillStyle = '#c5f6d9';
      ctx.font = 'bold 17px sans-serif';
      ctx.fillText(handLabel(p.hole, state.community), 649, y + 24, 211);
    } else {
      badge(420, y + 8, 132, showdown ? `In pot  ${p.committed}` : `Bet  ${p.streetBet}`, '#071f26', ink);
      const status = !p.inHand ? 'OUT' : p.folded ? 'FOLDED' : showdown ? 'WON BY FOLD' : p.allIn ? 'ALL-IN' : active ? 'TO PLAY' : 'IN HAND';
      badge(566, y + 8, 198, status, active ? '#ffdb87' : '#143d3e', active ? '#142c2c' : ink);
    }
  });
  return png(canvas, true);
}

function adjustCoins(db, guildId, userId, delta) {
  if (!delta) return { credited: 0, held: 0 };
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guildId, userId);
  const bal = economy.member(db, guildId, userId).coins;
  if (delta < 0) {
    if (bal + delta < 0) fail(`You need at least ${Math.abs(delta)} server coins for this buy-in.`);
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

function nextActiveSeat(state, fromIdx) {
  const n = state.players.length;
  for (let step = 1; step <= n; step++) {
    const idx = (fromIdx + step) % n;
    const p = state.players[idx];
    if (p.inHand && !p.folded && !p.allIn) return idx;
  }
  return -1;
}

function dealNextHand(state) {
  const alive = state.players.filter((p) => p.chips > 0);
  if (alive.length < 2) fail('At least 2 players with chips are required for another hand.');
  state.deck = makeDeck();
  state.community = [];
  state.street = 'preflop';
  state.phase = 'playing';
  state.handNumber += 1;
  state.lastSummary = null;

  const n = state.players.length;
  do {
    state.dealer = (state.dealer + 1) % n;
  } while (state.players[state.dealer].chips <= 0);

  for (const p of state.players) {
    p.inHand = p.chips > 0;
    p.folded = !p.inHand;
    p.allIn = false;
    p.streetBet = 0;
    p.committed = 0;
    p.acted = false;
    p.lastActedBet = -1;
    p.hole = p.inHand ? [state.deck.pop(), state.deck.pop()] : [];
  }

  const activeIndices = state.players.map((p, idx) => (p.inHand ? idx : -1)).filter((x) => x >= 0);
  const dPos = activeIndices.indexOf(state.dealer);
  const sbIdx = activeIndices.length === 2 ? activeIndices[dPos] : activeIndices[(dPos + 1) % activeIndices.length];
  const bbIdx = activeIndices.length === 2 ? activeIndices[(dPos + 1) % 2] : activeIndices[(dPos + 2) % activeIndices.length];

  const postBlind = (idx, amount) => {
    const p = state.players[idx];
    const paid = Math.min(p.chips, amount);
    p.chips -= paid;
    p.streetBet += paid;
    p.committed += paid;
    if (p.chips === 0) p.allIn = true;
  };
  postBlind(sbIdx, state.sb);
  postBlind(bbIdx, state.sb * 2);

  state.currentBet = Math.max(state.players[sbIdx].streetBet, state.players[bbIdx].streetBet);
  state.minRaise = state.sb * 2;
  state.lastFullRaiseBet = state.currentBet;
  state.turn = nextActiveSeat(state, bbIdx);
  if (state.turn === -1) advanceStreetOrShowdown(state);
}

function canPlayerRaise(state, p) {
  if (!p || p.allIn || p.folded) return false;
  if (p.lastActedBet === undefined || p.lastActedBet < 0) return true;
  return state.currentBet - p.lastActedBet >= state.minRaise;
}

function bettingComplete(state) {
  const inPlay = state.players.filter((p) => p.inHand && !p.folded);
  if (inPlay.length <= 1) return true;
  const canAct = inPlay.filter((p) => !p.allIn);
  if (canAct.length === 0) return true;
  if (canAct.length === 1 && canAct[0].streetBet >= state.currentBet) return true;
  return canAct.every((p) => p.acted && p.streetBet === state.currentBet);
}

function advanceStreetOrShowdown(state) {
  const contenders = state.players.filter((p) => p.inHand && !p.folded);
  if (contenders.length <= 1) {
    finishHand(state);
    return;
  }

  const canBet = contenders.filter((p) => !p.allIn);
  const runOut = canBet.length <= 1;

  while (true) {
    if (state.street === 'preflop') {
      state.community.push(state.deck.pop(), state.deck.pop(), state.deck.pop());
      state.street = 'flop';
    } else if (state.street === 'flop') {
      state.community.push(state.deck.pop());
      state.street = 'turn';
    } else if (state.street === 'turn') {
      state.community.push(state.deck.pop());
      state.street = 'river';
    } else {
      finishHand(state);
      return;
    }

    for (const p of state.players) {
      p.streetBet = 0;
      p.acted = false;
      p.lastActedBet = -1;
    }
    state.currentBet = 0;
    state.minRaise = state.sb * 2;
    state.lastFullRaiseBet = 0;

    if (!runOut) {
      state.turn = nextActiveSeat(state, state.dealer);
      if (state.turn !== -1) return;
    }
  }
}

function finishHand(state) {
  state.phase = 'showdown';
  state.street = 'showdown';
  const results = settlePots(state.players, state.community, state.dealer >= 0 ? state.dealer : 0);
  state.lastSummary = results
    .map((r) => `${r.winners.map((id) => `<@${id}>`).join(' & ')} won **${r.amount} chips** (${r.handName})`)
    .join('\n');
}

function applyPokerAction(state, seatIdx, action, raiseTo) {
  if (state.phase !== 'playing' || state.turn !== seatIdx) fail('It is not your turn.');
  const p = state.players[seatIdx];
  const toCall = Math.max(0, state.currentBet - p.streetBet);
  const raiseAllowed = canPlayerRaise(state, p);

  if (action === 'fold') {
    p.folded = true;
    p.acted = true;
    p.lastActedBet = state.currentBet;
  } else if (action === 'call') {
    const paid = Math.min(p.chips, toCall);
    p.chips -= paid;
    p.streetBet += paid;
    p.committed += paid;
    if (p.chips === 0) p.allIn = true;
    p.acted = true;
    p.lastActedBet = state.currentBet;
  } else if (action === 'allin') {
    if (!raiseAllowed && p.chips > toCall) {
      fail('Betting was not reopened by the short all-in — you can only Call or Fold.');
    }
    const paid = p.chips;
    p.chips = 0;
    p.streetBet += paid;
    p.committed += paid;
    p.allIn = true;
    p.acted = true;
    if (p.streetBet > state.currentBet) {
      const raiseIncrement = p.streetBet - state.currentBet;
      if (raiseIncrement >= state.minRaise) {
        state.minRaise = raiseIncrement;
        state.lastFullRaiseBet = p.streetBet;
      }
      state.currentBet = p.streetBet;
      for (const other of state.players) {
        if (other !== p && other.inHand && !other.folded && !other.allIn) other.acted = false;
      }
    }
    p.lastActedBet = state.currentBet;
  } else if (action === 'raise') {
    if (!raiseAllowed) {
      fail('Betting was not reopened by the short all-in — you can only Call or Fold.');
    }
    const target = Number(raiseTo);
    const minTarget = state.currentBet === 0 ? state.sb * 2 : state.currentBet + state.minRaise;
    if (!Number.isInteger(target) || target < minTarget) {
      fail(`Enter a whole chip amount of at least ${minTarget}.`);
    }
    const needed = target - p.streetBet;
    if (needed > p.chips) fail(`You only have ${p.chips} chips left (use All-In to wager everything).`);
    p.chips -= needed;
    p.streetBet = target;
    p.committed += needed;
    if (p.chips === 0) p.allIn = true;
    state.minRaise = Math.max(state.minRaise, target - state.currentBet);
    state.currentBet = target;
    state.lastFullRaiseBet = target;
    p.acted = true;
    p.lastActedBet = state.currentBet;
    for (const other of state.players) {
      if (other !== p && other.inHand && !other.folded && !other.allIn) other.acted = false;
    }
  } else {
    fail('Unknown poker action.');
  }

  if (bettingComplete(state)) {
    advanceStreetOrShowdown(state);
  } else {
    state.turn = nextActiveSeat(state, seatIdx);
    if (state.turn === -1) advanceStreetOrShowdown(state);
  }
}

function betPrompt(state, player) {
  const toCall = Math.max(0, state.currentBet - player.streetBet);
  const minTotal = state.currentBet === 0 ? state.sb * 2 : state.currentBet + state.minRaise;
  const maxTotal = player.streetBet + player.chips;
  const canRaise = canPlayerRaise(state, player);
  const action = toCall ? `Call **${Math.min(toCall, player.chips)}**` : 'Check';
  if (player.chips <= toCall) return `${action} all-in or fold.`;
  if (!canRaise) return `${action} or fold. The short all-in did not reopen betting.`;
  if (maxTotal < minTotal) return `${action} · All-in to **${maxTotal}** or fold.`;
  return `${action} · ${state.currentBet ? 'Raise to' : 'Bet'} **${minTotal}** or more · Fold`;
}

function pokerPayload(match, state) {
  if (state.phase === 'lobby') {
    const seats = state.players.map((p, idx) => `${idx + 1}. <@${p.id}> (${p.chips} chips)`).join('\n');
    return {
      content: `**Texas Hold’em** · ${state.players.length}/6 seats · ${state.buyin ? `Buy-in **${state.buyin} coins**` : 'Free 1,000-chip table'} · Blinds **${state.sb}/${state.sb * 2}**\n${seats}\nThe host can deal when two or more players are seated.`,
      components: [
        new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId(`zeta:poker:join:${match.id}`).setLabel('Join Table').setStyle(ButtonStyle.Primary).setDisabled(state.players.length >= 6),
          new ButtonBuilder().setCustomId(`zeta:poker:start:${match.id}`).setLabel('Deal Hand').setStyle(ButtonStyle.Success).setDisabled(state.players.length < 2),
          new ButtonBuilder().setCustomId(`zeta:poker:close:${match.id}`).setLabel('Cancel').setStyle(ButtonStyle.Danger),
        ),
      ],
      allowedMentions: { parse: [] },
    };
  }

  const png = renderPokerTable(state);
  const rows = [];
  let headline;

  if (state.phase === 'playing') {
    const active = state.players[state.turn];
    const toCall = Math.max(0, state.currentBet - active.streetBet);
    const raiseAllowed = canPlayerRaise(state, active);
    const minTotal = state.currentBet === 0 ? state.sb * 2 : state.currentBet + state.minRaise;
    headline = `**Texas Hold’em · Hand #${state.handNumber}** · ${state.street.toUpperCase()}\n<@${active.id}> to play · ${betPrompt(state, active)}`;
    rows.push(
      new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId(`zeta:poker:peek:${match.id}`).setLabel('My cards').setStyle(ButtonStyle.Secondary),
        new ButtonBuilder().setCustomId(`zeta:poker:call:${match.id}`).setLabel(toCall ? `Call ${Math.min(toCall, active.chips)}` : 'Check').setStyle(ButtonStyle.Primary),
        new ButtonBuilder().setCustomId(`zeta:poker:raise:${match.id}`).setLabel(state.currentBet ? 'Raise' : 'Bet').setStyle(ButtonStyle.Success).setDisabled(!raiseAllowed || active.chips <= toCall || active.streetBet + active.chips < minTotal),
        new ButtonBuilder().setCustomId(`zeta:poker:allin:${match.id}`).setLabel('All-In').setStyle(ButtonStyle.Danger).setDisabled(!raiseAllowed && active.chips > toCall),
        new ButtonBuilder().setCustomId(`zeta:poker:fold:${match.id}`).setLabel('Fold').setStyle(ButtonStyle.Secondary),
      ),
    );
  } else {
    const canContinue = state.players.filter((p) => p.chips > 0).length >= 2;
    headline = `**Texas Hold’em · Hand #${state.handNumber} result**\n${state.lastSummary || 'Hand complete.'}`;
    if (!canContinue) headline += state.buyin ? '\nThe host can cash out the table.' : '\nOne stack remains. The host can close the table.';
    const btns = [];
    if (canContinue) {
      btns.push(new ButtonBuilder().setCustomId(`zeta:poker:next:${match.id}`).setLabel('Next Hand').setStyle(ButtonStyle.Success));
    }
    btns.push(new ButtonBuilder().setCustomId(`zeta:poker:close:${match.id}`).setLabel(state.buyin ? 'Cash Out & Close' : 'End Table').setStyle(ButtonStyle.Danger));
    rows.push(new ActionRowBuilder().addComponents(...btns));
  }

  return {
    content: headline,
    files: [{ attachment: png, name: 'poker.png', description: `${state.street} · Board ${state.community.map(cardText).join(' ') || 'empty'} · Pot ${state.players.reduce((sum, p) => sum + p.committed, 0)} · Dealer seat ${state.dealer + 1}` }],
    components: rows,
    allowedMentions: { parse: [] },
  };
}

const data = new SlashCommandBuilder()
  .setName('poker')
  .setDescription('Play multiplayer Texas Hold’em with private hole cards')
  .setDMPermission(false)
  .addSubcommand((s) =>
    s
      .setName('start')
      .setDescription('Open a 2–6 player Texas Hold’em table')
      .addIntegerOption((o) =>
        o.setName('buyin').setDescription('Optional server-coin buy-in (0 = free 1,000 chips, or 100–50000)').setMinValue(0).setMaxValue(50000),
      )
      .addIntegerOption((o) =>
        o.setName('small-blind').setDescription('Small blind amount (default 2% of stack)').setMinValue(1).setMaxValue(5000),
      ),
  )
  .addSubcommand((s) =>
    s
      .setName('resume')
      .setDescription('Repost an active poker table if its message failed or was deleted')
      .addStringOption((o) => o.setName('table-id').setDescription('Optional table ID')),
  );

async function openPoker(i, db, buyin = 0, sbInput = null) {
  if (buyin > 0 && buyin < 100) fail('Use 0 for free chips, or a server-coin buy-in between 100 and 50,000.');
  const canSend =
    i.channel?.isSendable?.() &&
    i.channel.permissionsFor?.(i.member)?.has([P.ViewChannel, P.SendMessages]) &&
    i.channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.AttachFiles]);
  if (!canSend) fail('You and Zetacord need permission to post images in this channel.');

  const stack = buyin > 0 ? buyin : 1000;
  const sb = sbInput ?? Math.max(10, Math.floor(stack / 50));
  if (sb * 4 > stack) fail('Small blind is too large for the starting chip stack.');

  const id = randomBytes(6).toString('hex');
  const state = {
    phase: 'lobby',
    street: 'lobby',
    buyin,
    startingStack: stack,
    sb,
    dealer: -1,
    handNumber: 0,
    deck: [],
    community: [],
    currentBet: 0,
    minRaise: sb * 2,
    turn: 0,
    lastSummary: null,
    players: [
      {
        id: i.user.id,
        name: i.member?.displayName || i.user.username,
        chips: stack,
        hole: [],
        inHand: true,
        folded: false,
        allIn: false,
        streetBet: 0,
        committed: 0,
        acted: false,
      },
    ],
  };

  economy.transaction(db, () => {
    if (buyin > 0) adjustCoins(db, i.guildId, i.user.id, -buyin);
    db.prepare(`
      INSERT INTO poker_tables(id,guild_id,channel_id,message_id,host_id,status,state,updated_at)
      VALUES(?,?,?,?,?,?,?,?)
    `).run(id, i.guildId, i.channelId, null, i.user.id, 'lobby', JSON.stringify(state), Date.now());
  });

  const match = { id, guild_id: i.guildId, channel_id: i.channelId, host_id: i.user.id, status: 'lobby' };
  let sent;
  try {
    sent = await i.channel.send(pokerPayload(match, state));
  } catch (error) {
    economy.transaction(db, () => {
      const row = db.prepare('SELECT status FROM poker_tables WHERE id=?').get(id);
      if (row && row.status !== 'done') {
        if (buyin > 0) adjustCoins(db, i.guildId, i.user.id, buyin);
        db.prepare('DELETE FROM poker_tables WHERE id=?').run(id);
      }
    });
    throw error;
  }
  db.prepare('UPDATE poker_tables SET message_id=? WHERE id=?').run(sent.id, id);
  return i.reply({
    content: `Texas Hold’em table opened in <#${i.channelId}>.`,
    flags: MessageFlags.Ephemeral,
    allowedMentions: { parse: [] },
  });
}

async function editPublicPoker(i, db, match, payload) {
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
        db.prepare('UPDATE poker_tables SET channel_id=?, message_id=? WHERE id=?').run(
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

async function deliverPublicPoker(i, db, match, payload) {
  try {
    await i.update(payload);
    return true;
  } catch {
    const recovered = await editPublicPoker(i, db, match, payload);
    const msg = recovered
      ? 'Action saved and the poker table message was refreshed.'
      : `Action saved, but the table message could not be updated. Run \`/poker resume table-id:${match.id}\` to restore it.`;
    await i.reply?.({ content: msg, flags: MessageFlags.Ephemeral }).catch(() => {});
    return recovered;
  }
}

async function execute(i, { db }) {
  const sub = i.options.getSubcommand();
  if (sub === 'resume') {
    const canSend =
      i.channel?.isSendable?.() &&
      i.channel.permissionsFor?.(i.member)?.has([P.ViewChannel, P.SendMessages]) &&
      i.channel.permissionsFor?.(i.guild.members.me)?.has([P.ViewChannel, P.SendMessages, P.AttachFiles]);
    if (!canSend) fail('You and Zetacord need permission to post images in this channel.');
    const tableId = i.options.getString('table-id')?.trim();
    const candidates = tableId
      ? [db.prepare('SELECT * FROM poker_tables WHERE id=? AND guild_id=?').get(tableId, i.guildId)].filter(Boolean)
      : db
          .prepare("SELECT * FROM poker_tables WHERE guild_id=? AND status IN ('lobby','active') ORDER BY updated_at DESC LIMIT 20")
          .all(i.guildId);
    const match = candidates.find((row) => {
      const st = JSON.parse(row.state);
      return row.host_id === i.user.id || st.players?.some((p) => p.id === i.user.id);
    });
    if (!match) fail('No matching poker table found for you.');
    const state = JSON.parse(match.state);
    const sent = await i.channel.send(pokerPayload(match, state));
    if (sent?.id) {
      db.prepare('UPDATE poker_tables SET channel_id=?, message_id=?, updated_at=? WHERE id=?').run(
        i.channel.id || match.channel_id,
        sent.id,
        Date.now(),
        match.id,
      );
    }
    return i.reply({ content: `Restored poker table \`${match.id}\` in <#${i.channelId}>.`, flags: MessageFlags.Ephemeral });
  }
  return openPoker(i, db, i.options.getInteger('buyin') ?? 0, i.options.getInteger('small-blind'));
}

async function component(i, { db }) {
  if (typeof i.customId !== 'string' || !i.customId.startsWith('zeta:poker:')) return false;
  const [, , action, tableId] = i.customId.split(':');
  const match = db.prepare('SELECT * FROM poker_tables WHERE id=? AND guild_id=?').get(tableId, i.guildId);
  if (!match) {
    await i.reply({ content: 'This poker table no longer exists.', flags: MessageFlags.Ephemeral });
    return true;
  }
  if (match.status === 'done') {
    await i.reply({ content: 'This poker table has already closed.', flags: MessageFlags.Ephemeral });
    return true;
  }
  const state = JSON.parse(match.state);
  const isHost = i.user.id === match.host_id || i.memberPermissions?.has(P.ManageGuild);

  if (action === 'close') {
    if (!isHost) fail('Only the table host or a server manager can close the table.');
    const isManager = Boolean(i.memberPermissions?.has(P.ManageGuild));
    const notes = [];
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status, state FROM poker_tables WHERE id=?').get(match.id);
      if (!fresh || fresh.status === 'done') fail('This poker table is already closed.');
      const curState = JSON.parse(fresh.state);
      const prevPhase = curState.phase;
      if (prevPhase === 'playing' && !isManager) {
        fail('Finish the current hand before cashing out the poker table.');
      }
      curState.phase = 'done';
      const updated = db
        .prepare("UPDATE poker_tables SET status='done', state=?, updated_at=? WHERE id=? AND status<>'done'")
        .run(JSON.stringify(curState), Date.now(), match.id);
      if (updated.changes !== 1) fail('This poker table is already closed.');
      if (curState.buyin > 0) {
        for (const p of curState.players) {
          const cash = prevPhase === 'playing' ? p.chips + p.committed : p.chips;
          if (cash > 0) {
            const res = adjustCoins(db, match.guild_id, p.id, cash);
            notes.push(
              res.held > 0
                ? `<@${p.id}>: ${res.credited} coins (+${res.held} in \`/boardgame claim\`)`
                : `<@${p.id}>: ${cash} coins`,
            );
          }
        }
      }
    });
    await deliverPublicPoker(i, db, match, {
      content: notes.length ? `**Poker table cashed out:**\n${notes.join(' · ')}` : 'Poker table closed.',
      files: [],
      components: [],
      allowedMentions: { parse: [] },
    });
    return true;
  }

  if (action === 'join') {
    if (state.phase !== 'lobby') fail('This poker table has already started.');
    if (state.players.some((p) => p.id === i.user.id)) fail('You are already seated at this table.');
    if (state.players.length >= 6) fail('This poker table is full (6 players).');
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status FROM poker_tables WHERE id=?').get(match.id);
      if (!fresh || fresh.status !== 'lobby') fail('This poker table is no longer accepting players.');
      if (state.buyin > 0) adjustCoins(db, match.guild_id, i.user.id, -state.buyin);
      state.players.push({
        id: i.user.id,
        name: i.member?.displayName || i.user.username,
        chips: state.startingStack,
        hole: [],
        inHand: true,
        folded: false,
        allIn: false,
        streetBet: 0,
        committed: 0,
        acted: false,
        lastActedBet: -1,
      });
      const res = db.prepare("UPDATE poker_tables SET state=?, updated_at=? WHERE id=? AND status='lobby'").run(JSON.stringify(state), Date.now(), match.id);
      if (res.changes !== 1) fail('This poker table is no longer accepting players.');
    });
    await deliverPublicPoker(i, db, match, pokerPayload(match, state));
    return true;
  }

  if (action === 'start' || action === 'next') {
    if (action === 'start' && !isHost) fail('Only the table host can deal the first hand.');
    if (action === 'next' && !state.players.some((p) => p.id === i.user.id) && !isHost) {
      fail('Only seated players can deal the next hand.');
    }
    if (action === 'start' && state.phase !== 'lobby') fail('The table already started.');
    if (action === 'next' && state.phase !== 'showdown') fail('Finish the current hand first.');
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status FROM poker_tables WHERE id=?').get(match.id);
      if (!fresh || fresh.status === 'done') fail('This poker table has already closed.');
      dealNextHand(state);
      const res = db
        .prepare("UPDATE poker_tables SET status='active', state=?, updated_at=? WHERE id=? AND status<>'done'")
        .run(JSON.stringify(state), Date.now(), match.id);
      if (res.changes !== 1) fail('This poker table has already closed.');
    });
    match.status = 'active';
    await deliverPublicPoker(i, db, match, pokerPayload(match, state));
    return true;
  }

  const seatIdx = state.players.findIndex((p) => p.id === i.user.id);
  if (seatIdx === -1) fail('Only seated players can use these controls.');

  if (action === 'peek') {
    const p = state.players[seatIdx];
    if (!p.hole.length) fail('You have no hole cards in this hand.');
    const board = state.community.map(cardText).join('  ');
    const active = state.phase === 'playing' && state.turn === seatIdx;
    const status = p.folded ? 'Folded' : state.phase === 'showdown' ? 'Hand complete' : p.allIn ? 'All-in' :
      active ? betPrompt(state, p) : `Waiting for <@${state.players[state.turn].id}>.`;
    const peek = new EmbedBuilder()
      .setColor(0x178269)
      .setTitle(`Hole cards · ${p.hole.map(cardText).join('  ')}`)
      .setDescription(`**${handLabel(p.hole, state.community)}**\n${board ? `Board  \`${board}\`` : 'Preflop'}`)
      .addFields(
        { name: 'Stack', value: String(p.chips), inline: true },
        { name: 'Street bet', value: String(p.streetBet), inline: true },
        { name: active ? 'Your turn' : 'Status', value: status },
      )
      .setFooter({ text: `Hand #${state.handNumber} · ${state.street.toUpperCase()}` });
    await i.reply({ embeds: [peek], flags: MessageFlags.Ephemeral, allowedMentions: { parse: [] } });
    return true;
  }

  if (state.phase !== 'playing') fail('No active betting round.');
  if (state.turn !== seatIdx) fail('It is not your turn.');

  if (action === 'raise' && i.isButton?.()) {
    if (!canPlayerRaise(state, state.players[seatIdx])) {
      fail('Betting was not reopened by the short all-in — you can only Call or Fold.');
    }
    const minTarget = state.currentBet === 0 ? state.sb * 2 : state.currentBet + state.minRaise;
    const modal = new ModalBuilder()
      .setCustomId(`zeta:poker:raisemodal:${match.id}`)
      .setTitle(state.currentBet ? 'Texas Hold’em · Raise' : 'Texas Hold’em · Bet')
      .addComponents(
        new ActionRowBuilder().addComponents(
          new TextInputBuilder()
            .setCustomId('amount')
            .setLabel(`Total street bet · Minimum ${minTarget}`)
            .setPlaceholder(`${minTarget}–${state.players[seatIdx].streetBet + state.players[seatIdx].chips} chips`)
            .setStyle(TextInputStyle.Short)
            .setRequired(true),
        ),
      );
    await i.showModal(modal);
    return true;
  }

  if (action === 'raisemodal' && i.isModalSubmit?.()) {
    const val = i.fields.getTextInputValue('amount');
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status FROM poker_tables WHERE id=?').get(match.id);
      if (!fresh || fresh.status !== 'active') fail('This poker table is no longer active.');
      applyPokerAction(state, seatIdx, 'raise', Number(val));
      const res = db.prepare("UPDATE poker_tables SET state=?, updated_at=? WHERE id=? AND status='active'").run(JSON.stringify(state), Date.now(), match.id);
      if (res.changes !== 1) fail('This poker table is no longer active.');
    });
    const synced = await editPublicPoker(i, db, match, pokerPayload(match, state));
    await i.reply({
      content: `Raised to **${val}** chips.${synced ? '' : ` (Public table could not be updated — run \`/poker resume table-id:${match.id}\`.)`}`,
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (['call', 'allin', 'fold'].includes(action)) {
    economy.transaction(db, () => {
      const fresh = db.prepare('SELECT status FROM poker_tables WHERE id=?').get(match.id);
      if (!fresh || fresh.status !== 'active') fail('This poker table is no longer active.');
      applyPokerAction(state, seatIdx, action);
      const res = db.prepare("UPDATE poker_tables SET state=?, updated_at=? WHERE id=? AND status='active'").run(JSON.stringify(state), Date.now(), match.id);
      if (res.changes !== 1) fail('This poker table is no longer active.');
    });
    await deliverPublicPoker(i, db, match, pokerPayload(match, state));
    return true;
  }

  return false;
}

function startGame(i, context) {
  return openPoker(i, context.db, 0, null);
}

module.exports = {
  init,
  commands: [{ data, execute }],
  component,
  startGame,
  evaluateHand,
  compareRanks,
  settlePots,
  dealNextHand,
  applyPokerAction,
  renderPokerTable,
};

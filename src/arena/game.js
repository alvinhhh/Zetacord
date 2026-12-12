'use strict';
const { fail } = require('../automation/safety');
const { match, owned, finish } = require('./store');
const MAX_TURNS = 24, TURN_MS = 180000, MATCH_MS = 1800000;
const abilities = { strike: 'Strike', ward: 'Ward', arc: 'Arc', mend: 'Mend' };
function fighter(card, drills) { const training = Math.max(0, Math.min(20, drills)); return { name: card.name.slice(0, 64), hp: 90 + training * 2, max: 90 + training * 2, power: 12 + Math.floor(training / 4), focus: 0, shield: 0 }; }
function combat(row) { return JSON.parse(row.combat); }
function intact(db, row) { return Boolean(owned(db, row.guild, row.a, row.card_a) && owned(db, row.guild, row.b, row.card_b)); }
function act(db, row, user, action, now) {
  if (row.state !== 'active' || row.expires <= now) fail('This match is no longer active. Use /arena status.');
  if (row.next_user !== user) fail('Wait for your turn.');
  if (!intact(db, row)) return finish(db, row, null, 'Character ownership changed. Match closed without ranking changes.', now, false);
  const state = combat(row), mine = user === row.a ? state.a : state.b, theirs = user === row.a ? state.b : state.a;
  const opponent = user === row.a ? row.b : row.a;
  if (action === 'concede') return finish(db, row, opponent, 'The active player conceded.', now);
  if (!Object.hasOwn(abilities, action)) fail('Unknown arena ability.');
  if (['arc', 'mend'].includes(action) && mine.focus < 2) fail('Arc and Mend require 2 focus. Strike or Ward builds focus.');
  // A ward lasts until it absorbs a hit; repeated wards replace rather than stack it.
  let report;
  if (action === 'ward') { mine.shield = 14; mine.focus = Math.min(3, mine.focus + 1); report = `${mine.name} raised a ward and gathered focus.`; }
  else if (action === 'mend') { mine.focus -= 2; const restored = Math.min(18, mine.max - mine.hp); mine.hp += restored; report = `${mine.name} restored ${restored} vitality.`; }
  else {
    const raw = action === 'arc' ? mine.power + 14 : mine.power;
    if (action === 'arc') mine.focus -= 2; else mine.focus = Math.min(3, mine.focus + 1);
    const absorbed = Math.min(theirs.shield, action === 'arc' ? Math.floor(raw / 2) : raw);
    theirs.shield = Math.max(0, theirs.shield - absorbed); const damage = raw - absorbed; theirs.hp = Math.max(0, theirs.hp - damage);
    report = `${mine.name} used ${abilities[action]} for ${damage} damage${absorbed ? ` (${absorbed} warded)` : ''}.`;
  }
  const turns = row.turns + 1;
  // Persist a short history with the same versioned move. Older boards only have result.
  const history = state.log ?? (row.turns && row.result ? [{ turn: row.turns, report: row.result }] : []);
  state.log = [...history.slice(-2), { turn: turns, report }];
  const changed = db.prepare('UPDATE arena_matches SET combat=?,turns=?,next_user=?,version=version+1,expires=?,result=? WHERE id=? AND version=? AND state=\'active\'').run(JSON.stringify(state), turns, opponent, Math.min(now + TURN_MS, row.created + MATCH_MS), report, row.id, row.version);
  if (!changed.changes) fail('This arena turn has already changed.');
  row = match(db, row.id);
  if (theirs.hp <= 0) return finish(db, row, user, report + ' The opposing fighter fell.', now);
  if (turns >= MAX_TURNS) {
    const difference = state.a.hp * state.b.max - state.b.hp * state.a.max;
    return finish(db, row, difference === 0 ? null : difference > 0 ? row.a : row.b, report + ' The 24-action limit was reached; remaining vitality percentage decides the result.', now);
  }
  return row;
}
module.exports = { MAX_TURNS, TURN_MS, MATCH_MS, abilities, fighter, combat, intact, act };

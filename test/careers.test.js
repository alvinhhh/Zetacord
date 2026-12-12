'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const arcade = require('../src/arcade');
const arcstore = require('../src/arcade/store');
const careers = require('../src/arcade/careers');
const economy = require('../src/engagement/store');
const engagement = require('../src/engagement');
const { HOUR } = require('../src/arcade/catalog');
let sequence = 0;
function game(t, path = ':memory:') {
  const db = new DatabaseSync(path); arcade.init(db); arcade.init(db); let closed = false; t.after(() => { if (!closed) db.close(); });
  const act = (action, args = {}, now = 0, extra = {}) => careers.perform(db, { guild: 'guild', user: 'user', interaction: `career-${++sequence}`, action, args, now, ...extra });
  const choose = (career = 'courier', now = 0) => act('choose', { career }, now);
  const advance = (count = 25, start = 0) => { let result; for (let n = 0; n < count; n++) result = act('shift', {}, start + n * careers.SHIFT_MS); return result; };
  return { db, act, choose, advance, profile: () => careers.profile(db, 'guild', 'user'), close: () => { db.close(); closed = true; } };
}
async function at(now, fn) { const original = Date.now; Date.now = () => now; try { return await fn(); } finally { Date.now = original; } }
function unrelated(db) {
  return ['engagement_members', 'engagement_inventory', 'engagement_shop', 'arcade_players', 'arcade_inventory', 'arcade_pets', 'arcade_plots', 'arcade_adventures', 'arcade_achievements', 'arcade_discoveries'].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
}
test('career command schema extends arcade without replacing existing routes or exceeding Discord limits', () => {
  const data = arcade.commands[0].data.toJSON(); assert.ok(data.options.length <= 25); const names = data.options.map(o => o.name);
  for (const key of ['start', 'buy', 'sell', 'fish', 'jobs', 'job', 'shift', 'prestige']) assert.ok(names.includes(key));
  assert.deepEqual(data.options.find(o => o.name === 'job').options[0].choices.map(o => o.value), ['courier', 'keeper', 'gardener']);
});
test('job catalog/profile reads create no player, wallet, supplies or receipts', t => {
  const g = game(t); assert.match(careers.describe(g.db, 'guild', 'user'), /No career selected/); assert.equal(g.profile(), null);
  for (const table of ['arcade_careers', 'arcade_players', 'engagement_members', 'engagement_receipts', 'arcade_inventory']) assert.equal(g.db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, 0);
});
test('career selection initializes the existing kit once and switching retains advancement/cooldown', t => {
  const g = game(t); g.choose(); const inventory = arcstore.inventory(g.db, 'guild', 'user'); g.choose('keeper'); assert.deepEqual(arcstore.inventory(g.db, 'guild', 'user'), inventory);
  g.act('shift'); g.choose('gardener', 1); assert.equal(g.profile().total_shifts, 1); assert.equal(g.profile().cycle_shifts, 1); assert.equal(g.profile().last_shift, 0); assert.equal(g.profile().career, 'gardener');
  assert.throws(() => g.act('shift', {}, 1), economy.InputError); assert.equal(g.act('shift', {}, careers.SHIFT_MS).earned, 30);
});
test('shift reward uses server coins and arcade XP with exact cooldown/time boundaries', t => {
  const g = game(t); g.choose(); const first = g.act('shift', {}, 0); assert.equal(first.earned, 30); assert.equal(first.coins, 30); assert.equal(arcstore.profile(g.db, 'guild', 'user', 0).xp, 10);
  assert.throws(() => g.act('shift', {}, careers.SHIFT_MS - 1), economy.InputError); assert.equal(g.profile().total_shifts, 1);
  assert.equal(g.act('shift', {}, careers.SHIFT_MS).profile.total_shifts, 2); assert.throws(() => g.act('shift', {}, 0), economy.InputError);
});
test('advancement at 5/12/20/25 shifts increases the following shift reward within caps', t => {
  const g = game(t); g.choose(); const tiers = new Map([[5, ['Practiced', 35]], [12, ['Specialist', 40]], [20, ['Lead', 45]], [25, ['Master', 50]]]);
  for (let n = 1; n <= 26; n++) { const before = g.profile(), result = g.act('shift', {}, (n - 1) * careers.SHIFT_MS); assert.equal(result.earned, before.payout); if (tiers.has(n)) { const [rank, payout] = tiers.get(n); assert.equal(result.profile.rank, rank); assert.equal(result.profile.payout, payout); assert.equal(result.promoted, true); } }
  assert.equal(g.profile().cycle_shifts, 25); assert.equal(g.profile().total_shifts, 26);
});
test('career receipts bind normalized action/options/actor and prevent duplicate coins or XP', t => {
  const g = game(t); g.choose(); const first = g.act('shift', {}, 0, { interaction: 'same' }); assert.deepEqual(g.act('shift', {}, HOUR, { interaction: 'same' }), first); assert.equal(g.profile().total_shifts, 1);
  assert.throws(() => g.act('choose', { career: 'keeper' }, HOUR, { interaction: 'same' }), economy.InputError);
  assert.throws(() => g.act('shift', {}, HOUR, { interaction: 'same', user: 'other' }), economy.InputError);
});
test('prestige is ineligible before 25 shifts and preview alone resets nothing or credits nothing', t => {
  const g = game(t); g.choose(); assert.throws(() => g.act('preview', { channel: 'channel' }), economy.InputError); g.advance();
  const before = unrelated(g.db), old = g.profile(), preview = g.act('preview', { channel: 'channel' }, 24 * careers.SHIFT_MS + 1);
  assert.match(preview.token, /^[a-f0-9]{24}$/); assert.deepEqual(unrelated(g.db), before); assert.deepEqual(g.profile(), old); assert.equal(preview.coinDelta, 0); assert.equal(preview.previousPayout, 50); assert.equal(preview.resetPayout, 32);
});
test('prestige confirmation binds member, guild, channel, token, state and exact expiry', t => {
  const g = game(t); g.choose(); g.advance(); const time = 24 * careers.SHIFT_MS + 1, preview = g.act('preview', { channel: 'channel' }, time);
  const confirm = { channel: 'channel', token: preview.token };
  for (const [args, when, extra] of [[{ ...confirm, channel: 'other' }, time + 1, {}], [{ ...confirm, token: '0'.repeat(24) }, time + 1, {}], [confirm, time + careers.CONFIRM_MS, {}], [confirm, time + 1, { user: 'other' }], [confirm, time + 1, { guild: 'other' }]]) assert.throws(() => g.act('prestige', args, when, extra), economy.InputError);
  assert.equal(g.profile().prestige, 0); assert.equal(g.act('prestige', confirm, time + careers.CONFIRM_MS - 1).profile.prestige, 1);
});
test('a newer preview or intervening career state change invalidates old confirmation tokens', t => {
  const g = game(t); g.choose(); g.advance(); const time = 24 * careers.SHIFT_MS + 1, first = g.act('preview', { channel: 'channel' }, time), second = g.act('preview', { channel: 'channel' }, time + 1);
  assert.notEqual(first.token, second.token); assert.throws(() => g.act('prestige', { channel: 'channel', token: first.token }, time + 2), economy.InputError);
  g.choose('keeper', time + 2); assert.throws(() => g.act('prestige', { channel: 'channel', token: second.token }, time + 3), economy.InputError);
});
test('prestige resets only career cycle/rank and preserves items, coins, pets, plots, adventures, XP and cooldown', t => {
  const g = game(t); g.choose(); g.advance(); let n = 0;
  const action = (action, args) => arcstore.perform(g.db, { guild: 'guild', user: 'user', interaction: `arcade-${++n}`, action, args, now: 24 * careers.SHIFT_MS + 1 });
  action('adopt', { species: 'cat' }); action('plant', { crop: 'turnip', plot: 1 }); action('adventure', { choice: null });
  economy.stock(g.db, 'guild', 'badge', 'Server badge', 1); economy.buy(g.db, 'guild', 'user', 'badge', 1);
  const time = 24 * careers.SHIFT_MS + 2, preview = g.act('preview', { channel: 'channel' }, time), before = unrelated(g.db), old = g.profile();
  const result = g.act('prestige', { channel: 'channel', token: preview.token }, time + 1, { interaction: 'prestige-once' });
  assert.deepEqual(unrelated(g.db), before); assert.equal(result.coinDelta, 0); assert.equal(result.profile.prestige, 1); assert.equal(result.profile.cycle_shifts, 0); assert.equal(result.profile.total_shifts, old.total_shifts); assert.equal(result.profile.last_shift, old.last_shift); assert.equal(result.profile.career, old.career); assert.equal(result.profile.payout, 32);
  assert.throws(() => g.act('shift', {}, 25 * careers.SHIFT_MS - 1), economy.InputError); assert.equal(g.act('shift', {}, 25 * careers.SHIFT_MS).earned, 32);
  assert.deepEqual(g.act('prestige', { channel: 'channel', token: preview.token }, time + 2, { interaction: 'prestige-once' }), result);
});
test('five voluntary prestiges cap bonuses and reward scaling without wiping arcade progress', t => {
  const g = game(t); g.choose(); let now = 0;
  for (let cycle = 0; cycle < 5; cycle++) {
    g.advance(25, now); now += 24 * careers.SHIFT_MS + 1;
    const preview = g.act('preview', { channel: 'channel' }, now); const result = g.act('prestige', { channel: 'channel', token: preview.token }, now + 1); assert.equal(result.profile.prestige, cycle + 1); now += careers.SHIFT_MS;
  }
  g.advance(25, now); assert.equal(g.profile().prestige, 5); assert.equal(g.profile().payout, 60); assert.equal(g.profile().total_shifts, 150); assert.equal(arcstore.profile(g.db, 'guild', 'user', now).xp, 1500);
  assert.throws(() => g.act('preview', { channel: 'channel' }, now + 25 * careers.SHIFT_MS), /limit of 5/);
});
test('full wallet and achievement credit roll back shift rewards, XP, advancement, cooldown and receipts', t => {
  const g = game(t); g.choose(); g.db.prepare('UPDATE engagement_members SET coins=?').run(economy.MAX); const before = unrelated(g.db), receipts = g.db.prepare('SELECT count(*) AS n FROM engagement_receipts').get().n;
  assert.throws(() => g.act('shift'), economy.InputError); assert.deepEqual(unrelated(g.db), before); assert.equal(g.profile().total_shifts, 0); assert.equal(g.db.prepare('SELECT count(*) AS n FROM engagement_receipts').get().n, receipts);
  g.db.prepare('UPDATE engagement_members SET coins=?').run(economy.MAX - 30); g.db.prepare('UPDATE arcade_players SET xp=1590').run();
  assert.throws(() => g.act('shift'), economy.InputError); assert.equal(arcstore.profile(g.db, 'guild', 'user', 0).xp, 1590); assert.equal(g.profile().last_shift, null);
  g.db.prepare('UPDATE engagement_members SET coins=0').run(); const result = g.act('shift'); assert.equal(result.earned, 30); assert.equal(result.coinDelta, 130); assert.equal(result.achievements[0].id, 'level_five');
});
test('forged careers/options/time values create no player or action receipt', t => {
  const g = game(t);
  for (const [action, args, now] of [['choose', { career: '__proto__' }, 0], ['choose', { career: 'constructor' }, 0], ['choose', { career: { toJSON: () => 'courier' } }, 0], ['shift', { coins: 10000 }, 0], ['shift', {}, -1], ['shift', {}, NaN], ['prestige', { channel: 'channel', token: 'not-a-token' }, 0], ['invent-coins', {}, 0]]) assert.throws(() => g.act(action, args, now), economy.InputError);
  assert.equal(g.profile(), null); assert.equal(g.db.prepare('SELECT count(*) AS n FROM engagement_receipts').get().n, 0); assert.equal(g.db.prepare('SELECT count(*) AS n FROM arcade_players').get().n, 0);
});
test('career state/cooldowns/rewards isolate guilds and members', t => {
  const g = game(t); g.choose(); g.act('shift'); g.act('choose', { career: 'keeper' }, 0, { user: 'other' }); g.act('shift', {}, 0, { user: 'other' }); g.act('choose', { career: 'gardener' }, 0, { guild: 'other' }); g.act('shift', {}, 0, { guild: 'other' });
  assert.equal(economy.member(g.db, 'guild', 'user').coins, 30); assert.equal(economy.member(g.db, 'guild', 'other').coins, 30); assert.equal(economy.member(g.db, 'other', 'user').coins, 30); assert.equal(g.profile().total_shifts, 1);
});
test('restart preserves shifts, confirmation expiry, explicit prestige and economy receipts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-careers-')); t.after(() => rmSync(dir, { recursive: true, force: true })); const path = join(dir, 'state.sqlite');
  const first = game(t, path); first.choose(); first.advance(); const now = 24 * careers.SHIFT_MS + 1, preview = first.act('preview', { channel: 'channel' }, now, { interaction: 'persist-preview' }); first.close();
  const next = game(t, path); assert.deepEqual(next.act('preview', { channel: 'channel' }, now + 1, { interaction: 'persist-preview' }), preview); const result = next.act('prestige', { channel: 'channel', token: preview.token }, now + 2, { interaction: 'persist-prestige' }); next.close();
  const last = game(t, path); assert.equal(last.profile().prestige, 1); assert.equal(last.profile().total_shifts, 25); assert.deepEqual(last.act('prestige', { channel: 'channel', token: preview.token }, now + 3, { interaction: 'persist-prestige' }), result);
});
test('public normal arcade routes complete selection, advancement, preview and prestige with private bounded replies', async t => {
  const g = game(t), messages = []; let command = 'jobs', selected = 'courier', token = null;
  const i = { guildId: 'guild', channelId: 'channel', user: { id: 'user' }, options: { getSubcommand: () => command, getString: key => key === 'career' ? selected : token }, reply: p => { messages.push(p); } };
  const run = async now => { i.id = `public-${++sequence}`; await at(now, () => arcade.commands[0].execute(i, { db: g.db })); const p = messages.at(-1); assert.ok(p.content.length <= 2000); assert.equal(p.flags, 64); assert.deepEqual(p.allowedMentions, { parse: [] }); return p; };
  await run(0); assert.equal(g.profile(), null); command = 'job'; await run(0); command = 'shift'; for (let n = 0; n < 25; n++) await run(n * careers.SHIFT_MS);
  command = 'prestige'; const preview = await run(24 * careers.SHIFT_MS + 1); assert.match(preview.content, /Next shift pay drops/); token = g.db.prepare('SELECT token FROM arcade_prestige_confirmations').get().token; await run(24 * careers.SHIFT_MS + 2); assert.equal(g.profile().prestige, 1);
  command = 'job'; selected = '__proto__'; const error = await run(24 * careers.SHIFT_MS + 3); assert.match(error.content, /Choose courier/);
});
test('public legacy economy work route keeps its own rewards/receipts/cooldown alongside career shifts', async t => {
  const g = game(t); g.choose(); g.act('shift'); const messages = [], command = engagement.commands.find(c => c.data.name === 'economy');
  const i = { guild: { id: 'guild' }, guildId: 'guild', user: { id: 'user', bot: false }, id: 'legacy-work', options: { getSubcommand: () => 'work' }, async deferReply() { this.deferred = true; }, async editReply(p) { messages.push(p); }, async reply(p) { messages.push(p); } };
  await at(0, () => command.execute(i, { db: g.db })); const balance = economy.member(g.db, 'guild', 'user').coins; assert.ok(balance >= 50 && balance <= 80);
  await at(HOUR, () => command.execute(i, { db: g.db })); assert.equal(economy.member(g.db, 'guild', 'user').coins, balance);
  i.id = 'legacy-too-early'; await at(careers.SHIFT_MS, () => command.execute(i, { db: g.db })); assert.match(messages.at(-1).content, /Available/); assert.equal(g.act('shift', {}, careers.SHIFT_MS).earned, 30);
  i.id = 'legacy-next'; await at(HOUR, () => command.execute(i, { db: g.db })); assert.match(messages.at(-1).content, /Earned/); assert.equal(economy.member(g.db, 'guild', 'user').work_at, HOUR);
});

test('capped arcade XP is reported accurately while career shift rewards remain bounded', t => {
  const g = game(t); g.choose(); g.db.prepare('UPDATE arcade_players SET xp=?').run(economy.MAX);
  const result = g.act('shift'); assert.equal(result.xpGain, 0); assert.equal(arcstore.profile(g.db, 'guild', 'user', 0).xp, economy.MAX); assert.match(careers.text(result), /and 0 arcade XP/); assert.ok(result.earned <= 60);
});

test('career progress previews the next tier, cooldown and actual post-promotion pay', t => {
  const g = game(t); g.choose('keeper');
  const before = g.advance(4);
  assert.match(careers.text(before), /1 more shift to \*\*Practiced\*\* · 35 coins/);
  assert.match(careers.text(before), /Next shift · 30 coins · <t:7200:R>/);
  assert.match(careers.describe(g.db, 'guild', 'user', 4 * careers.SHIFT_MS), /Ready with .*\/arcade shift/);
  const promoted = g.act('shift', {}, 4 * careers.SHIFT_MS);
  assert.match(careers.text(promoted), /Promoted to Practiced/);
  assert.match(careers.text(promoted), /7 more shifts to \*\*Specialist\*\* · 40 coins/);
  g.advance(20, 5 * careers.SHIFT_MS);
  assert.match(careers.describe(g.db, 'guild', 'user'), /Master rank.*\/arcade prestige/);
  const preview = careers.text(g.act('preview', { channel: 'c' }, 25 * careers.SHIFT_MS));
  assert.match(preview, /Next shift pay drops from 50 to 32/);
  assert.match(preview, /<t:45300:R>.*\/arcade prestige confirm:[0-9a-f]{24}/);
});

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const arcade = require('../src/arcade');
const store = require('../src/arcade/store');
const economy = require('../src/engagement/store');
const { MINUTE, HOUR, items, locations } = require('../src/arcade/catalog');

function game(t) {
  const db = new DatabaseSync(':memory:');
  arcade.init(db); arcade.init(db);
  t.after(() => db.close());
  let id = 0;
  const act = (action, args = {}, now = 0, extra = {}, rng = () => 0) => store.perform(db,
    { guild: 'guild', user: 'user', interaction: `interaction-${++id}`, action, args, now, ...extra }, rng);
  const profile = (now = 0, guild = 'guild', user = 'user') => store.profile(db, guild, user, now);
  const inventory = (guild = 'guild', user = 'user') => Object.fromEntries(store.inventory(db, guild, user).map(r => [r.item_id, r.quantity]));
  const fund = (amount = 1000) => db.prepare('UPDATE engagement_members SET coins=? WHERE guild_id=? AND user_id=?').run(amount, 'guild', 'user');
  const setXP = amount => db.prepare('UPDATE arcade_players SET xp=? WHERE guild_id=? AND user_id=?').run(amount, 'guild', 'user');
  return { db, act, profile, inventory, fund, setXP };
}
const inputError = fn => assert.throws(fn, store.InputError);

test('starter supplies are persistent, one-time, and independent of server XP', t => {
  const g = game(t);
  assert.equal(g.profile().started, false);
  assert.equal(g.db.prepare('SELECT COUNT(*) AS n FROM arcade_players').get().n, 0);
  assert.equal(g.act('start').started, true);
  assert.deepEqual(g.inventory(), { kibble: 3, seed_turnip: 3 });
  assert.equal(g.act('start').started, false);
  assert.deepEqual(g.inventory(), { kibble: 3, seed_turnip: 3 });
  assert.equal(economy.member(g.db, 'guild', 'user').opted_in, 0);
  g.act('fish');
  assert.equal(economy.member(g.db, 'guild', 'user').xp, 0);
  assert.equal(g.profile().xp, 12);
});

test('receipt replay never rerolls, regrants items, or changes historical results', t => {
  const g = game(t);
  const options = { interaction: 'fixed' };
  const first = g.act('fish', {}, 0, options, () => 99);
  assert.equal(first.item, 'glassfish');
  const again = g.act('fish', {}, HOUR, options, () => { throw new Error('must not reroll'); });
  assert.deepEqual(again, first);
  assert.equal(g.inventory().glassfish, 1);
  assert.equal(g.profile().coins, 10);
  assert.equal(g.profile().fish_caught, 1);
  assert.equal(g.db.prepare('SELECT COUNT(*) AS n FROM engagement_receipts').get().n, 1);
  inputError(() => g.act('fish', { location: 'lake' }, HOUR, options));
  inputError(() => g.act('start', {}, HOUR, options));
  inputError(() => g.act('fish', {}, HOUR, { ...options, user: 'other' }));
});

test('forged values and unknown action names leave no state or receipt', t => {
  const g = game(t);
  for (const [action, args] of [
    ['buy', { item: 'kibble', quantity: -1 }], ['buy', { item: 'kibble', quantity: 0.5 }],
    ['buy', { item: 'kibble', quantity: NaN }], ['buy', { item: 'kibble', quantity: Infinity }],
    ['buy', { item: { toJSON: () => 'kibble' }, quantity: 1 }], ['sell', { item: 'minnow', quantity: 0 }],
    ['sell', { item: 'seed_turnip' }], ['plant', { crop: 'turnip', plot: 4 }],
    ['plant', { crop: '__proto__', plot: 1 }], ['fish', { location: 'constructor' }],
    ['fish', { location: "pond'; DROP TABLE arcade_players;--" }], ['adopt', { species: '__proto__' }],
    ['invent-coins', {}],
  ]) inputError(() => g.act(action, args));
  inputError(() => g.act('start', {}, -1));
  inputError(() => g.act('start', {}, NaN));
  inputError(() => g.act('start', {}, 0, { guild: '' }));
  inputError(() => g.act('start', {}, 0, { interaction: '' }));
  assert.equal(g.profile().started, false);
  assert.deepEqual(g.inventory(), {});
  assert.equal(g.db.prepare('SELECT COUNT(*) AS n FROM engagement_receipts').get().n, 0);
});

test('fish cooldown is shared across locations and accepts exact expiry', t => {
  const g = game(t);
  g.act('fish');
  inputError(() => g.act('fish', {}, MINUTE - 1));
  inputError(() => g.act('fish', { location: 'lake' }, MINUTE - 1));
  g.act('fish', {}, MINUTE);
  assert.equal(g.profile().fish_caught, 2);
  assert.equal(g.profile().coins, 10); // First-catch reward only once.
  inputError(() => g.act('fish', {}, 0));
});

test('fishing locations and sequential rod upgrades require progression and existing coins', t => {
  const g = game(t);
  g.act('start');
  inputError(() => g.act('fish', { location: 'lake' }));
  inputError(() => g.act('buy', { item: 'rod_2' }));
  g.setXP(400); // Arcade level 3.
  inputError(() => g.act('buy', { item: 'rod_2' }));
  g.fund();
  g.act('buy', { item: 'rod_2' });
  assert.equal(g.profile().rod, 2);
  inputError(() => g.act('buy', { item: 'rod_2' }));
  inputError(() => g.act('buy', { item: 'rod_3' }));
  inputError(() => g.act('fish', { location: 'coast' }));
  g.setXP(900); // Arcade level 4.
  const catchResult = g.act('fish', { location: 'coast' }, 0, {}, () => 93);
  assert.equal(catchResult.item, 'pearlfin'); // Willow rod shifts roll +4 to 97.
  assert.equal(g.profile().fishing_location, 'coast');
  assert.equal(g.act('fish', {}, MINUTE).location, 'coast');
  g.setXP(1600);
  g.act('buy', { item: 'rod_3' });
  assert.equal(g.profile().rod, 3);
});

test('fish catalogue weighted boundaries are valid and every species is reachable', t => {
  const g = game(t);
  g.act('start'); g.setXP(900);
  g.db.prepare("UPDATE arcade_players SET rod=2 WHERE guild_id='guild'").run();
  let now = 0;
  const seen = new Set();
  for (const [location, spot] of Object.entries(locations)) {
    assert.equal(spot.fish.reduce((n, [, weight]) => n + weight, 0), 100);
    let cumulative = 0;
    for (const [item, weight] of spot.fish) {
      const draw = Math.max(0, cumulative - 4);
      assert.equal(g.act('fish', { location }, now, {}, () => draw).item, item);
      seen.add(item); cumulative += weight; now += MINUTE;
    }
  }
  assert.equal(seen.size, 9);
  assert.ok(g.profile().achievements.some(a => a.achievement === 'collector'));
});

test('sale consumes only arcade inventory, credits existing coins, and binds quantity to the receipt', t => {
  const g = game(t);
  g.act('fish'); g.act('fish', {}, MINUTE);
  const sold = g.act('sell', { item: 'minnow', quantity: 2 }, MINUTE, { interaction: 'sale' });
  assert.equal(sold.earned, 12);
  assert.equal(economy.member(g.db, 'guild', 'user').coins, 22);
  assert.equal(g.inventory().minnow, undefined);
  assert.deepEqual(g.act('sell', { item: 'minnow', quantity: 2 }, MINUTE, { interaction: 'sale' }), sold);
  inputError(() => g.act('sell', { item: 'minnow', quantity: 1 }, MINUTE, { interaction: 'sale' }));
  inputError(() => g.act('sell', { item: 'minnow' }));
  assert.equal(g.db.prepare('SELECT COUNT(*) AS n FROM engagement_inventory').get().n, 0);
});

test('purchases debit coins from daily claims and transfers, not a separate wallet', t => {
  const g = game(t);
  g.act('start');
  economy.claim(g.db, 'guild', 'donor', 'daily', 0);
  economy.transaction(g.db, () => economy.pay(g.db, 'guild', 'donor', 'user', 30));
  g.act('buy', { item: 'seed_turnip', quantity: 2 });
  assert.equal(economy.member(g.db, 'guild', 'user').coins, 20);
  assert.equal(g.inventory().seed_turnip, 5);
  inputError(() => g.act('buy', { item: 'seed_berry' }));
  inputError(() => g.act('buy', { item: 'kibble', quantity: 101 }));
  inputError(() => g.act('buy', { item: 'minnow' }));
});

test('full coin balance rolls back a sale and the receipt; spending allows retry', t => {
  const g = game(t);
  g.act('fish'); g.fund(economy.MAX);
  inputError(() => g.act('sell', { item: 'minnow' }, MINUTE, { interaction: 'retry-sale' }));
  assert.equal(g.inventory().minnow, 1);
  g.act('buy', { item: 'kibble' });
  g.act('sell', { item: 'minnow' }, MINUTE, { interaction: 'retry-sale' });
  assert.equal(g.inventory().minnow, undefined);
  assert.equal(g.profile().coins, economy.MAX - 2);
});

test('full achievement reward balance rolls back catches, cooldowns, and free starter grants', t => {
  const g = game(t);
  economy.claim(g.db, 'guild', 'user', 'daily', 0);
  g.fund(economy.MAX);
  inputError(() => g.act('fish'));
  assert.equal(g.profile().started, false);
  assert.deepEqual(g.inventory(), {});
  assert.equal(g.profile().last_fish, null);
  assert.equal(g.db.prepare('SELECT COUNT(*) AS n FROM arcade_discoveries').get().n, 0);
  g.fund(0); g.act('fish');
  assert.equal(g.profile().coins, 10);
});

test('inventory capacity is checked atomically on buying and fishing', t => {
  const g = game(t);
  g.act('start'); g.fund();
  g.db.prepare("UPDATE arcade_inventory SET quantity=? WHERE item_id='kibble'").run(store.LIMIT);
  inputError(() => g.act('buy', { item: 'kibble' }));
  assert.equal(g.profile().coins, 1000);
  g.db.prepare('INSERT INTO arcade_inventory VALUES (?,?,?,?)').run('guild', 'user', 'minnow', store.LIMIT);
  inputError(() => g.act('fish'));
  assert.equal(g.profile().last_fish, null);
  assert.equal(g.profile().xp, 0);
});

test('planting consumes seeds, rejects occupied plots and early harvests, collects once at maturity', t => {
  const g = game(t);
  const planted = g.act('plant', { crop: 'turnip', plot: 1 });
  assert.equal(planted.readyAt, 10 * MINUTE);
  assert.equal(g.inventory().seed_turnip, 2);
  inputError(() => g.act('plant', { crop: 'turnip', plot: 1 }));
  inputError(() => g.act('harvest', {}, 10 * MINUTE - 1));
  assert.equal(store.farm(g.db, 'guild', 'user', 10 * MINUTE - 1)[0].ready, false);
  const result = g.act('harvest', {}, 10 * MINUTE, { interaction: 'harvest' });
  assert.deepEqual(result.gathered, [{ plot: 1, item: 'turnip', quantity: 2 }]);
  assert.equal(g.profile().crops_harvested, 1);
  assert.equal(g.profile().xp, 15);
  assert.deepEqual(g.act('harvest', {}, HOUR, { interaction: 'harvest' }), result);
  inputError(() => g.act('harvest', {}, HOUR));
  g.act('plant', { crop: 'turnip', plot: 1 }, HOUR);
});

test('seed shortage and crop level requirements cannot create plots', t => {
  const g = game(t);
  inputError(() => g.act('plant', { crop: 'berry', plot: 1 }));
  g.act('start');
  for (let plot = 1; plot <= 3; plot++) g.act('plant', { crop: 'turnip', plot });
  g.act('harvest', {}, 10 * MINUTE);
  assert.ok(g.profile().achievements.some(a => a.achievement === 'green_thumb'));
  assert.equal(g.profile().coins, 25);
  inputError(() => g.act('plant', { crop: 'turnip', plot: 1 }, 10 * MINUTE));
  assert.equal(store.farm(g.db, 'guild', 'user', HOUR).filter(p => p.crop).length, 0);
});

test('mixed crop growth persists; harvest selects only ready plots and never expires produce', t => {
  const g = game(t);
  g.act('start'); g.fund(); g.setXP(400);
  g.act('buy', { item: 'seed_berry' }); g.act('buy', { item: 'seed_moonflower' });
  g.act('plant', { crop: 'turnip', plot: 1 });
  g.act('plant', { crop: 'berry', plot: 2 });
  g.act('plant', { crop: 'moonflower', plot: 3 });
  assert.equal(g.act('harvest', {}, 10 * MINUTE).gathered.length, 1);
  assert.equal(g.act('harvest', {}, 30 * MINUTE).gathered[0].item, 'berry');
  assert.equal(g.act('harvest', {}, 100 * HOUR).gathered[0].item, 'moonflower');
  assert.equal(g.inventory().moonflower, 2);
});

test('multi-plot harvest rolls back all earlier item gains when a later stack is full', t => {
  const g = game(t);
  g.act('plant', { crop: 'turnip', plot: 1 });
  g.setXP(100); g.fund(); g.act('buy', { item: 'seed_berry' });
  g.act('plant', { crop: 'berry', plot: 2 });
  g.db.prepare('INSERT INTO arcade_inventory VALUES (?,?,?,?)').run('guild', 'user', 'berry', store.LIMIT);
  inputError(() => g.act('harvest', {}, HOUR));
  assert.equal(g.inventory().turnip, undefined);
  assert.equal(g.profile().crops_harvested, 0);
  assert.equal(store.farm(g.db, 'guild', 'user', HOUR).filter(p => p.crop).length, 2);
});

test('pets charge once, allow one companion, decay without destructive effects, and feed on catches', t => {
  const g = game(t);
  g.act('start');
  inputError(() => g.act('adopt', { species: 'cat' }));
  g.fund(100);
  const adopted = g.act('adopt', { species: 'cat' }, 0, { interaction: 'adopt' });
  assert.equal(adopted.coins, 55); // 100 - 60 + companion reward 15.
  assert.deepEqual(g.act('adopt', { species: 'cat' }, HOUR, { interaction: 'adopt' }), adopted);
  inputError(() => g.act('adopt', { species: 'owl' }));
  assert.equal(store.pet(g.db, 'guild', 'user', HOUR).hunger, 75);
  assert.equal(store.pet(g.db, 'guild', 'user', HOUR).mood, 77);
  assert.equal(store.pet(g.db, 'guild', 'user', 100 * HOUR).hunger, 0);
  assert.equal(store.pet(g.db, 'guild', 'user', 100 * HOUR).species, 'cat');
  g.act('fish', {}, 100 * HOUR);
  const fed = g.act('care', { activity: 'feed', food: 'minnow' }, 100 * HOUR);
  assert.equal(fed.hunger, 25);
  assert.equal(g.inventory().minnow, undefined);
  assert.equal(store.pet(g.db, 'other', 'user', HOUR), null);
});

test('pet reads preserve decay anchor; care caps needs and refuses unsuitable food and backward time', t => {
  const g = game(t);
  g.act('start'); g.fund(); g.act('adopt', { species: 'otter' });
  for (let n = 1; n <= 12; n++) store.pet(g.db, 'guild', 'user', n * 5 * MINUTE);
  assert.equal(store.pet(g.db, 'guild', 'user', HOUR).hunger, 75);
  inputError(() => g.act('care', { activity: 'feed', food: 'seed_turnip' }, HOUR));
  g.act('care', { activity: 'feed' }, HOUR);
  assert.equal(store.pet(g.db, 'guild', 'user', HOUR).hunger, 100);
  inputError(() => g.act('care', { activity: 'feed' }, HOUR));
  inputError(() => g.act('care', { activity: 'play' }, 0));
  inputError(() => g.act('train', {}, 0));
  assert.equal(g.inventory().kibble, 2);
});

test('pet play and training cooldowns, food consumption, and bonuses interlock with fishing and adventures', t => {
  const g = game(t);
  g.act('start'); g.fund(); g.act('adopt', { species: 'owl' });
  g.act('train');
  inputError(() => g.act('train', {}, 30 * MINUTE - 1));
  g.act('train', {}, 30 * MINUTE);
  g.act('train', {}, HOUR);
  assert.equal(g.profile(HOUR).pet.skill, 3);
  assert.equal(g.inventory().kibble, undefined);
  assert.equal(g.act('fish', {}, HOUR).quantity, 2);
  assert.equal(g.act('adventure', {}, HOUR).adventure.supplies, 3);
  assert.equal(g.act('fish', {}, 100 * HOUR).quantity, 1);
  inputError(() => g.act('train', {}, 100 * HOUR));
  g.act('care', { activity: 'play' }, 100 * HOUR);
  inputError(() => g.act('care', { activity: 'play' }, 100 * HOUR + 10 * MINUTE - 1));
  g.act('care', { activity: 'play' }, 100 * HOUR + 10 * MINUTE);
});

test('training cap and missing pets cannot produce XP or consume food', t => {
  const g = game(t);
  inputError(() => g.act('train'));
  inputError(() => g.act('care', { activity: 'play' }));
  g.act('start'); g.fund(); g.act('adopt', { species: 'cat' });
  g.db.prepare('UPDATE arcade_pets SET skill=10').run();
  const before = g.profile();
  inputError(() => g.act('train'));
  assert.equal(g.profile().xp, before.xp);
  assert.equal(g.inventory().kibble, 3);
});

test('adventures persist preselected outcomes, expose stage-specific choices, and reject stale choices', t => {
  const g = game(t);
  let rolls = 0;
  const rng = () => { rolls++; return 99; };
  const first = g.act('adventure', {}, 0, { interaction: 'journey' }, rng);
  assert.equal(rolls, 3);
  assert.deepEqual(first.adventure.choices, ['bridge', 'woods']);
  assert.equal(first.adventure.rolls, undefined);
  g.act('adventure', {}, 1, {}, rng);
  assert.equal(rolls, 3);
  inputError(() => g.act('adventure', { choice: 'climb' }, 2));
  const moved = g.act('adventure', { choice: 'bridge' }, 3, { interaction: 'bridge' });
  assert.equal(moved.adventure.finds, 2);
  assert.deepEqual(g.act('adventure', { choice: 'bridge' }, 4, { interaction: 'bridge' }), moved);
  inputError(() => g.act('adventure', { choice: 'bridge' }, 4));
  assert.deepEqual(g.act('adventure', {}, 5, { interaction: 'journey' }, rng), first);
  assert.equal(store.adventure(g.db, 'guild', 'user', 5).stage, 1);
  g.act('adventure', { choice: 'search' }, 6);
  const completed = g.act('adventure', { choice: 'climb' }, 7, { interaction: 'complete' });
  assert.equal(completed.state, 'completed');
  assert.equal(completed.finds, 8);
  assert.equal(completed.earned, 84);
  assert.equal(g.inventory().relic, 5);
  assert.equal(g.profile().adventures_completed, 1);
  assert.deepEqual(g.act('adventure', { choice: 'climb' }, 8, { interaction: 'complete' }), completed);
  inputError(() => g.act('adventure', { choice: 'return' }, 8));
  inputError(() => g.act('adventure', {}, 30 * MINUTE - 1));
  assert.equal(g.act('adventure', {}, 30 * MINUTE).state, 'started');
});

test('unsuccessful adventure branches spend only supplies; return route remains playable', t => {
  const g = game(t);
  g.act('adventure');
  g.act('adventure', { choice: 'bridge' }, 1);
  g.act('adventure', { choice: 'help' }, 2);
  inputError(() => g.act('adventure', { choice: 'climb' }, 3));
  const completed = g.act('adventure', { choice: 'return' }, 4);
  assert.equal(completed.finds, 2);
  assert.equal(completed.earned, 36);
  assert.equal(completed.journal.length, 3);
  assert.equal(g.profile().coins, 36);
});

test('woodland and failed search branches work; adventure expiry and retry use exact boundaries', t => {
  const g = game(t);
  g.act('adventure');
  assert.equal(g.act('adventure', { choice: 'woods' }, 1).adventure.supplies, 3);
  assert.equal(g.act('adventure', { choice: 'search' }, 2).adventure.supplies, 2);
  assert.equal(store.adventure(g.db, 'guild', 'user', 20 * MINUTE).expired, true);
  inputError(() => g.act('adventure', { choice: 'return' }, 20 * MINUTE));
  inputError(() => g.act('adventure', {}, 30 * MINUTE - 1));
  assert.equal(g.profile().coins, 0);
  const restarted = g.act('adventure', {}, 30 * MINUTE);
  assert.equal(restarted.adventure.stage, 0);
  assert.equal(restarted.adventure.finds, 0);
});

test('adventure final reward failures preserve the current scene, with no partial payout', t => {
  const g = game(t);
  g.act('adventure');
  g.act('adventure', { choice: 'woods' }, 1);
  g.act('adventure', { choice: 'help' }, 2);
  g.fund(economy.MAX);
  inputError(() => g.act('adventure', { choice: 'return' }, 3, { interaction: 'reward' }));
  assert.equal(store.adventure(g.db, 'guild', 'user', 4).stage, 2);
  assert.equal(g.inventory().relic, undefined);
  assert.equal(g.profile().adventures_completed, 0);
  g.fund(0);
  g.act('adventure', { choice: 'return' }, 4, { interaction: 'reward' });
  assert.equal(g.profile().adventures_completed, 1);
});

test('trailblazer is awarded once, after three completed adventures', t => {
  const g = game(t);
  for (let round = 0; round < 4; round++) {
    const now = round * 30 * MINUTE;
    g.act('adventure', {}, now);
    g.act('adventure', { choice: 'woods' }, now + 1);
    g.act('adventure', { choice: 'help' }, now + 2);
    const result = g.act('adventure', { choice: 'return' }, now + 3);
    assert.equal(result.achievements.some(a => a.id === 'trailblazer'), round === 2);
  }
});

test('all player state, coins, cooldowns, discoveries and receipts isolate guilds and users', t => {
  const g = game(t);
  g.act('fish', {}, 0, { interaction: 'same' });
  g.act('plant', { crop: 'turnip', plot: 1 });
  g.fund(); g.act('adopt', { species: 'cat' }); g.act('adventure');
  assert.equal(g.profile(0, 'other', 'user').coins, 0);
  assert.deepEqual(g.inventory('other', 'user'), {});
  assert.equal(store.farm(g.db, 'other', 'user', HOUR)[0].crop, null);
  assert.equal(store.adventure(g.db, 'other', 'user', 0), null);
  assert.equal(store.pet(g.db, 'guild', 'other', 0), null);
  assert.equal(g.profile(0, 'guild', 'other').discoveries.length, 0);
  inputError(() => g.act('sell', { item: 'minnow' }, 0, { guild: 'other' }));
  inputError(() => g.act('harvest', {}, HOUR, { user: 'other' }));
  const other = g.act('fish', {}, 0, { guild: 'other', interaction: 'same' });
  assert.equal(other.coins, 10);
  assert.equal(other.quantity, 1);
  assert.equal(g.profile().fish_caught, 1);
});

test('a SQLite restart retains plots, pets, active adventure, inventory and replay receipts', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-arcade-'));
  const path = join(dir, 'arcade.sqlite');
  let db = new DatabaseSync(path);
  t.after(() => { db.close(); rmSync(dir, { recursive: true, force: true }); });
  arcade.init(db);
  let id = 0;
  const act = (action, args = {}, now = 0, interaction = `i${++id}`) => store.perform(db, { guild: 'g', user: 'u', action, args, now, interaction }, () => 99);
  const caught = act('fish', {}, 0, 'caught');
  economy.claim(db, 'g', 'u', 'daily', 0);
  act('adopt', { species: 'cat' });
  act('plant', { crop: 'turnip', plot: 1 });
  act('adventure'); act('adventure', { choice: 'woods' }, 1);
  db.close(); db = new DatabaseSync(path); arcade.init(db);
  assert.deepEqual(act('fish', {}, MINUTE, 'caught'), caught);
  assert.equal(store.pet(db, 'g', 'u', HOUR).hunger, 75);
  assert.equal(store.adventure(db, 'g', 'u', MINUTE).stage, 1);
  assert.equal(store.inventory(db, 'g', 'u').find(r => r.item_id === 'glassfish').quantity, 1);
  assert.equal(act('harvest', {}, HOUR).gathered.length, 1);
  act('adventure', { choice: 'help' }, 2);
  assert.equal(act('adventure', { choice: 'return' }, 3).state, 'completed');
});

test('Discord command definitions serialize; reads are private, bounded, and leave no player state', async t => {
  const g = game(t);
  const command = arcade.commands[0];
  const json = command.data.toJSON();
  assert.equal(json.name, 'arcade');
  assert.equal(json.dm_permission, false);
  assert.ok(json.options.length <= 25);
  for (const name of ['guide', 'profile', 'inventory', 'shop', 'farm', 'pet', 'achievements']) {
    let payload;
    await command.execute({ guildId: 'guild', user: { id: 'user' }, options: { getSubcommand: () => name }, reply: r => { payload = r; } }, { db: g.db });
    assert.ok(payload.content.length > 0 && payload.content.length <= 2000, name);
    assert.equal(payload.flags, 64);
    assert.deepEqual(payload.allowedMentions, { parse: [] });
  }
  assert.equal(g.profile().started, false);
  let dm;
  await command.execute({ guildId: null, reply: r => { dm = r; } }, { db: g.db });
  assert.match(dm.content, /servers/);
});

test('Discord mutation adapter handles expected input errors and returns bounded item lists', async t => {
  const g = game(t);
  let payload;
  const i = { guildId: 'guild', id: 'discord-fish', user: { id: 'user' }, options: { getSubcommand: () => 'fish', getString: () => null }, reply: r => { payload = r; } };
  await arcade.commands[0].execute(i, { db: g.db });
  assert.match(payload.content, /Caught 1/);
  i.id = 'discord-too-early';
  await arcade.commands[0].execute(i, { db: g.db });
  assert.match(payload.content, /Fishing available/);
  for (const id of Object.keys(items)) g.db.prepare('INSERT OR REPLACE INTO arcade_inventory VALUES (?,?,?,?)').run('guild', 'user', id, store.LIMIT);
  i.options = { getSubcommand: () => 'inventory' };
  await arcade.commands[0].execute(i, { db: g.db });
  assert.ok(payload.content.length <= 2000);
});

function discord(t) {
  const g = game(t);
  let current = 0, index = 0;
  t.mock.method(Date, 'now', () => current);
  const run = async (action, options = {}, id = `view-${++index}`) => {
    let reply;
    await arcade.commands[0].execute({ guildId: 'guild', user: { id: 'user' }, id, options: {
      getSubcommand: () => action, getString: key => options[key] ?? null, getInteger: key => options[key] ?? null,
    }, reply: payload => { reply = payload; } }, { db: g.db });
    assert.equal(reply.flags, 64);
    assert.deepEqual(reply.allowedMentions, { parse: [] });
    assert.ok(reply.content.length <= 2000);
    for (const field of reply.embeds?.[0].fields || []) assert.ok(field.value.length <= 1024);
    return reply;
  };
  return { ...g, run, clock: value => { current = value; } };
}

test('plots use persisted planting times, stop short of 100% and switch to harvest at the boundary', async t => {
  const g = discord(t);
  await g.run('plant', { crop: 'turnip', plot: 1 });
  g.clock(5 * MINUTE);
  const half = await g.run('farm');
  assert.match(half.embeds[0].fields[0].value, /█████░░░░░` 50%/);
  assert.match(half.embeds[0].fields[0].value, /Ready <t:600:R>/);
  assert.match(half.embeds[0].fields[1].name, /Plot 2 · Empty/);
  g.clock(10 * MINUTE - 1);
  assert.match((await g.run('farm')).embeds[0].fields[0].value, /99%/);
  g.clock(10 * MINUTE);
  const ripe = await g.run('farm');
  assert.match(ripe.embeds[0].fields[0].value, /100% · Ready to harvest/);
  assert.match(ripe.content, /1\/3 ready.*\n.*\/arcade harvest/);
  assert.match((await g.run('harvest')).content, /2 × Turnip · 8 coins/);
});

test('shop, inventory and catch receipts show real unlocks, stack prices, XP and the cap', async t => {
  const g = discord(t);
  const fish = await g.run('fish', {}, 'catch');
  const item = Object.keys(g.inventory()).find(id => items[id].value);
  assert.match(fish.content, /Next cast <t:60:R>/);
  assert.match(fish.embeds[0].fields[0].name, /New species/);
  assert.match(fish.embeds[0].fields[0].value, new RegExp('Sell for ' + items[item].value));
  assert.match(fish.embeds[0].fields.at(-1).value, /88 XP to level 2.*\nLevel 2 unlocks Lantern lake and Berry seed/);
  g.setXP(400);
  const shop = await g.run('shop');
  assert.match(JSON.stringify(shop), /Willow rod.*90 coins short/);
  assert.match(JSON.stringify(shop), /Level 5 \+ Willow rod/);
  assert.deepEqual(await g.run('fish', {}, 'catch'), fish);
  for (const id of Object.keys(items)) g.db.prepare('INSERT OR REPLACE INTO arcade_inventory VALUES (?,?,?,?)').run('guild', 'user', id, store.LIMIT);
  const inventory = await g.run('inventory');
  assert.match(inventory.embeds[0].fields[0].value, /1,000,000 × Pearlfin.*90,000,000 coins/);
  assert.match(inventory.embeds[0].fields.at(-1).value, /\/market sell/);
  const sale = await g.run('sell', { item: 'pearlfin', quantity: 1000 }, 'sale');
  assert.match(sale.content, /Sold 1,000 × Pearlfin.*90,000 coins.*\n.*999,000 left/);
  g.setXP(economy.MAX);
  assert.match((await g.run('profile')).content, /XP cap reached/);
  assert.deepEqual(await g.run('sell', { item: 'pearlfin', quantity: 1000 }, 'sale'), sale);
  assert.match(await g.run('achievements').then(p => p.content), /Earned.*First catch/);
});

test('pet status recommends care, respects the cooldown and replays a dated training snapshot', async t => {
  const g = discord(t);
  await g.run('start'); g.fund();
  const adopted = await g.run('adopt', { species: 'cat' });
  assert.match(JSON.stringify(adopted), /Fullness.*80\/100.*Mood.*80\/100/);
  const trained = await g.run('train', {}, 'training');
  assert.match(JSON.stringify(trained), /Training 1\/10 · 2 pet food.*Next training <t:1800:R>/);
  g.clock(30 * MINUTE);
  assert.match(JSON.stringify(await g.run('pet')), /Ready for .*\/arcade train/);
  await g.run('train');
  g.clock(HOUR); await g.run('train');
  assert.match(JSON.stringify(await g.run('pet')), /Active · Double catches/);
  g.clock(24 * HOUR);
  const needs = await g.run('pet');
  assert.match(JSON.stringify(needs), /Paused.*activity:feed.*activity:play.*Buy pet food/);
  assert.deepEqual(await g.run('train', {}, 'training'), trained);
});

test('adventure buttons bind actor, message, route and stage, survive delivery retries and never reveal rolls', async t => {
  const { ComponentType, MessageFlags, PermissionFlagsBits } = require('discord.js');
  const g = discord(t), guildId = '100000000000000001', user = { id: '100000000000000002' };
  const context = { db: g.db, config: { server: { id: guildId } } };
  const client = { user: { id: '100000000000000003', bot: true } };
  let panel, error, count = 0;
  const begin = () => arcade.commands[0].execute({ guildId, user, id: `begin-${++count}`,
    options: { getSubcommand: () => 'adventure', getString: () => null }, reply: p => { panel = p; } }, context);
  const buttons = () => panel.components[0].toJSON().components.map(b => ({ ...b, customId: b.custom_id }));
  const click = (index, extras = {}) => ({
    id: `route-${++count}`, guildId, channelId: 'c', client, user, isButton: () => true, componentType: ComponentType.Button,
    customId: buttons()[index].customId, message: { author: client.user, channelId: 'c', flags: { has: flag => flag === MessageFlags.Ephemeral },
      components: [{ type: ComponentType.ActionRow, components: buttons() }] },
    reply: p => { error = p; }, update: p => { panel = p; }, ...extras,
  });
  await begin();
  assert.match(panel.content, /1\/3.*Ends <t:1200:R>/);
  assert.ok(!JSON.stringify(panel).includes('"rolls"'));
  assert.ok(buttons().every(b => b.customId.length <= 100));
  const old = click(0);
  await arcade.component(click(0, { user: { id: '100000000000000004' } }), context);
  assert.match(error.content, /Only the player/);
  const fake = click(0); fake.message.author = { bot: true, id: 'other' };
  await arcade.component(fake, context); assert.match(error.content, /unavailable/);
  const publicClick = click(0, { channel: { isThread: () => true }, memberPermissions: { has: bit => bit === PermissionFlagsBits.SendMessages } });
  publicClick.message.flags.has = () => false;
  await arcade.component(publicClick, context); assert.match(error.content, /permission/);
  assert.equal(store.adventure(g.db, guildId, user.id, 0).stage, 0);
  await assert.rejects(arcade.component({ ...old, update() { throw Error('delivery failed'); } }, context), /delivery failed/);
  await arcade.component(old, context);
  assert.match(panel.content, /2\/3/);
  await arcade.component({ ...old, id: 'extra' }, context);
  assert.match(error.content, /scene has changed/);
  await arcade.component(click(0), context);
  assert.match(panel.content, /3\/3/);
  assert.equal(buttons()[0].disabled, true); assert.equal(buttons()[1].disabled, false);
  await arcade.component(click(0), context); assert.match(error.content, /unavailable/);
  await arcade.component(old, context); assert.match(panel.content, /3\/3/);
  const finish = click(1);
  await arcade.component(finish, context);
  assert.deepEqual(panel.components, []); assert.match(panel.content, /Journey complete/);
  const after = store.profile(g.db, guildId, user.id, 0);
  await arcade.component(finish, context); assert.deepEqual(store.profile(g.db, guildId, user.id, 0), after);
  g.clock(30 * MINUTE); await begin();
  await arcade.component({ ...old, id: 'different-trip' }, context);
  assert.match(error.content, /scene has changed/);
  assert.equal(store.adventure(g.db, guildId, user.id, 30 * MINUTE).stage, 0);
  g.clock(50 * MINUTE); await arcade.component(click(1), context);
  assert.match(error.content, /expired/); assert.equal(error.flags, MessageFlags.Ephemeral);
  g.clock(60 * MINUTE); await begin();
  const plain = click(1, { channel: { isThread: () => true }, memberPermissions: { has: bit => bit === PermissionFlagsBits.SendMessagesInThreads },
    appPermissions: { has: bit => bit !== PermissionFlagsBits.EmbedLinks } });
  plain.message.flags.has = () => false;
  await arcade.component(plain, context);
  assert.match(panel.content, /2\/3[\s\S]*Help courier[\s\S]*Search clearing/);
  assert.deepEqual(panel.embeds, []);
  assert.equal(buttons().length, 2);
});

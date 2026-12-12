'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { MessageFlags } = require('discord.js');
const game = require('../src/creatures');

const guild = '100000000000000001'; const user = '100000000000000002'; const other = '100000000000000003';
function setup(t, file = ':memory:') {
  const c = { db: new DatabaseSync(file), config: { server: { id: guild } } };
  game.init(c.db); game.init(c.db); t.after(() => c.db.close());
  let serial = 200000000000000000n;
  function request(action, extra = {}) { return { guild, user, interaction: String(++serial), action, now: 1000, ...extra }; }
  function seed(id = 'wickroot', copies = 3, essence = 0, owner = user) {
    c.db.prepare('INSERT OR IGNORE INTO creature_players(guild_id,user_id,essence) VALUES (?,?,?)').run(guild, owner, essence);
    c.db.prepare('INSERT OR REPLACE INTO creature_inventory VALUES (?,?,?,?)').run(guild, owner, id, copies);
  }
  function interaction(action, values = {}, extra = {}) {
    const replies = [];
    return { id: String(++serial), guildId: guild, user: { id: user, bot: false }, replies,
      options: { getSubcommand: () => action, getString: name => values[name] ?? null, getInteger: name => values[name] ?? null },
      async reply(payload) { replies.push(payload); }, ...extra };
  }
  return { c, request, seed, interaction };
}

test('command exposes the standalone draw, collection, release, evolve and guide routes', () => {
  const definition = game.commands[0].data.toJSON();
  assert.equal(definition.name, 'creature');
  assert.deepEqual(definition.options.map(option => option.name), ['draw', 'collection', 'release', 'evolve', 'guide']);
  assert.equal(definition.options.find(option => option.name === 'release').options[0].choices.length, 9);
  assert.equal(definition.options.find(option => option.name === 'evolve').options[0].choices.length, 3);
});

test('weighted draw boundaries cover all rarities and exclude evolution-only creatures', t => {
  const s = setup(t);
  const rolls = [[0, 'wickroot'], [299, 'wickroot'], [300, 'puddlecap'], [599, 'puddlecap'], [600, 'pebbleskip'], [849, 'pebbleskip'],
    [850, 'fernwhorl'], [919, 'fernwhorl'], [920, 'duskspindle'], [979, 'duskspindle'], [980, 'starweft'], [999, 'starweft']];
  for (const [index, [roll, expected]] of rolls.entries()) {
    const result = game.perform(s.c.db, s.request('draw', { now: 1000 + index * game.COOLDOWN }), maximum => { assert.equal(maximum, 1000); return roll; });
    assert.equal(result.species, expected); assert.equal(result.ok, true);
  }
  assert.equal(game.collect(s.c.db, guild, user).draws, rolls.length);
  assert.ok(game.collect(s.c.db, guild, user).creatures.every(row => game.species.find(item => item.id === row.species_id).weight > 0));
});

test('draw cooldown and successful/failed receipts are stable on retries without rerolling', t => {
  const s = setup(t); let calls = 0; const roll = () => { calls++; return 0; };
  const firstRequest = s.request('draw'); const first = game.perform(s.c.db, firstRequest, roll);
  assert.equal(first.copies, 1);
  assert.deepEqual(game.perform(s.c.db, { ...firstRequest, now: 1000 + game.COOLDOWN }, roll), first);
  const blocked = s.request('draw', { now: 1001 }); const failure = game.perform(s.c.db, blocked, roll);
  assert.equal(failure.ok, false); assert.match(failure.message, /Next capsule/);
  assert.deepEqual(game.perform(s.c.db, { ...blocked, now: 1000 + game.COOLDOWN }, roll), failure);
  assert.equal(calls, 1);
  assert.equal(game.perform(s.c.db, s.request('draw', { now: 1000 + game.COOLDOWN }), roll).copies, 2);
  assert.equal(calls, 2);
});

test('inventory, cooldown and exact draw outcomes survive a real SQLite close and reopen', t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'zetacord-creatures-'));
  t.after(() => fs.rmSync(directory, { force: true, recursive: true }));
  const file = path.join(directory, 'game.sqlite'); const s = setup(t, file);
  const request = s.request('draw'); const outcome = game.perform(s.c.db, request, () => 999);
  s.c.db.close(); s.c.db = new DatabaseSync(file); game.init(s.c.db);
  assert.deepEqual(game.perform(s.c.db, request, () => { throw new Error('Retry must not reroll'); }), outcome);
  assert.equal(game.collect(s.c.db, guild, user).creatures[0].species_id, 'starweft');
  assert.equal(game.perform(s.c.db, s.request('draw', { now: 1001 }), () => 0).ok, false);
});

test('release converts duplicates to essence, protects the last copy and charges only once', t => {
  const s = setup(t); s.seed('wickroot', 3);
  const request = s.request('release', { species: 'wickroot', count: 2 }); const result = game.perform(s.c.db, request);
  assert.deepEqual(result, { ok: true, action: 'release', species: 'wickroot', count: 2, copies: 1, essence: 2 });
  assert.deepEqual(game.perform(s.c.db, request), result);
  assert.equal(game.collect(s.c.db, guild, user).essence, 2);
  const blocked = game.perform(s.c.db, s.request('release', { species: 'wickroot' }));
  assert.equal(blocked.ok, false); assert.match(blocked.message, /last copy|at least one/);
  for (const count of [0, -1, 1.5, 101]) assert.equal(game.perform(s.c.db, s.request('release', { species: 'wickroot', count })).ok, false);
  assert.equal(game.perform(s.c.db, s.request('release', { species: 'unknown' })).ok, false);
});

test('all evolution recipes consume two duplicates and two essence, preserve originals and stack evolved copies', t => {
  const s = setup(t); s.seed('wickroot', 5, 4);
  const firstRequest = s.request('evolve', { species: 'wickroot' }); const first = game.perform(s.c.db, firstRequest);
  assert.equal(first.evolved, 'groveglow'); assert.equal(first.copies, 3); assert.equal(first.essence, 2);
  assert.deepEqual(game.perform(s.c.db, firstRequest), first);
  const second = game.perform(s.c.db, s.request('evolve', { species: 'wickroot' }));
  assert.equal(second.evolvedCopies, 2); assert.equal(second.copies, 1); assert.equal(second.essence, 0);
  assert.equal(game.perform(s.c.db, s.request('release', { species: 'groveglow' })).essence, 1);
  for (const [source, expected] of [['puddlecap', 'rainmantle'], ['pebbleskip', 'cragwhorl']]) {
    s.seed(source, 3); s.c.db.prepare('UPDATE creature_players SET essence=2 WHERE guild_id=? AND user_id=?').run(guild, user);
    const result = game.perform(s.c.db, s.request('evolve', { species: source }));
    assert.equal(result.evolved, expected); assert.equal(result.copies, 1);
  }
});

test('failed evolution is atomic for missing copies/essence, unsupported species and full stacks', t => {
  const s = setup(t); s.seed('wickroot', 2, 2);
  assert.equal(game.perform(s.c.db, s.request('evolve', { species: 'wickroot' })).ok, false);
  assert.equal(game.collect(s.c.db, guild, user).essence, 2);
  s.seed('wickroot', 3); s.c.db.prepare('UPDATE creature_players SET essence=0').run();
  assert.equal(game.perform(s.c.db, s.request('evolve', { species: 'wickroot' })).ok, false);
  for (const id of ['starweft', 'unknown', '__proto__', 'constructor']) assert.equal(game.perform(s.c.db, s.request('evolve', { species: id })).ok, false);
  s.c.db.prepare('UPDATE creature_players SET essence=2').run(); s.seed('groveglow', 1_000_000);
  assert.equal(game.perform(s.c.db, s.request('evolve', { species: 'wickroot' })).ok, false);
  assert.equal(game.collect(s.c.db, guild, user).essence, 2);
  assert.equal(game.collect(s.c.db, guild, user).creatures.find(row => row.species_id === 'wickroot').quantity, 3);
});

test('receipts bind actor/action/arguments and all inventory stays scoped to guild and member', t => {
  const s = setup(t); const request = s.request('draw'); game.perform(s.c.db, request, () => 0);
  for (const change of [{ user: other }, { action: 'release', species: 'wickroot' }, { species: 'puddlecap' }]) {
    assert.throws(() => game.perform(s.c.db, { ...request, ...change }, () => 999), /different request/);
  }
  assert.equal(game.collect(s.c.db, guild, other).creatures.length, 0);
  const separate = game.perform(s.c.db, { ...request, guild: other }, () => 999);
  assert.equal(separate.species, 'starweft');
  assert.equal(game.collect(s.c.db, guild, user).creatures[0].species_id, 'wickroot');
});

test('unexpected draw failure rolls back inventory and cooldown without consuming the interaction', t => {
  const s = setup(t); const request = s.request('draw');
  assert.throws(() => game.perform(s.c.db, request, () => -1), /Invalid creature draw/);
  assert.equal(s.c.db.prepare('SELECT COUNT(*) AS n FROM creature_receipts').get().n, 0);
  assert.equal(game.collect(s.c.db, guild, user).draws, 0);
  assert.equal(game.perform(s.c.db, request, () => 0).copies, 1);
});

test('actual command handlers make private readable replies and concurrent draws award at most one capsule', async t => {
  const s = setup(t); const first = s.interaction('draw'), second = s.interaction('draw');
  await Promise.all([game.commands[0].execute(first, s.c), game.commands[0].execute(second, s.c)]);
  assert.equal(game.collect(s.c.db, guild, user).draws, 1);
  assert.equal([first, second].filter(i => /Capsule opened/.test(i.replies[0].content)).length, 1);
  for (const i of [first, second]) {
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral); assert.deepEqual(i.replies[0].allowedMentions, { parse: [] });
  }
  for (const action of ['collection', 'guide']) {
    const i = s.interaction(action); await game.commands[0].execute(i, s.c);
    assert.equal(i.replies[0].flags, MessageFlags.Ephemeral); assert.ok(i.replies[0].content.length <= 2000);
  }
  s.seed('wickroot', 5); const release = s.interaction('release', { species: 'wickroot', count: 2 });
  await game.commands[0].execute(release, s.c); assert.match(release.replies[0].content, /Released 2/);
  const evolve = s.interaction('evolve', { species: 'wickroot' });
  await game.commands[0].execute(evolve, s.c); assert.match(evolve.replies[0].content, /Groveglow/);
});

test('command rejects DMs, foreign guilds and bots without touching game state', async t => {
  const s = setup(t);
  for (const extra of [{ guildId: null }, { guildId: other }, { user: { id: user, bot: true } }]) {
    const i = s.interaction('draw', {}, extra); await game.commands[0].execute(i, s.c);
    assert.match(i.replies[0].content, /configured server/);
  }
  assert.equal(s.c.db.prepare('SELECT COUNT(*) AS n FROM creature_players').get().n, 0);
});

test('capsule cards use the selected species odds, keep the original dex snapshot and mark duplicate copies', async t => {
  const s = setup(t);
  const run = async (id, roll, now) => {
    game.perform(s.c.db, s.request('draw', { interaction: id, now }), () => roll);
    const i = s.interaction('draw', {}, { id });
    await game.commands[0].execute(i, s.c);
    return i.replies[0];
  };
  const first = await run('200000000000010001', 999, 1000);
  assert.match(first.content, /Starweft.*New species.*\nNext capsule: <t:1801:R>/);
  assert.match(first.embeds[0].fields[0].name, /Mythic · 2%/);
  assert.match(first.embeds[0].fields[1].value, /1\/9 species/);
  const second = await run('200000000000010002', 0, 1000 + game.COOLDOWN);
  assert.notEqual(first.embeds[0].color, second.embeds[0].color);
  assert.match(JSON.stringify(second), /Common · 30%.*2\/9 species.*2 more Wickroot and 2 more essence/);
  const third = await run('200000000000010003', 0, 1000 + game.COOLDOWN * 2);
  assert.match(third.content, /Copy 2/);
  assert.deepEqual(await run('200000000000010001', 0, 1000 + game.COOLDOWN * 3), first);
  assert.equal(game.collect(s.c.db, guild, user).draws, 3);
});

test('dex separates missing and evolution-only creatures, tracks recipe readiness and reports post-action totals', async t => {
  const s = setup(t);
  const run = async (action, args) => {
    const i = s.interaction(action, args);
    await game.commands[0].execute(i, s.c);
    return i.replies[0];
  };
  const empty = await run('collection');
  assert.match(empty.content, /0\/9 species.*\n.*Capsule ready/);
  assert.match(JSON.stringify(empty), /Groveglow · Evolution only/);
  s.seed('wickroot', 5, 2);
  s.seed('starweft', 1000000);
  const before = await run('collection');
  assert.match(JSON.stringify(before), /1,000,000.*Ready · .*\/creature evolve species:wickroot/);
  const result = await run('evolve', { species: 'wickroot' });
  assert.match(JSON.stringify(result), /3 × Wickroot · 1 × Groveglow · 0 essence/);
  const release = await run('release', { species: 'starweft', count: 2 });
  assert.match(release.content, /999,998 remaining · 2 essence total/);
  assert.match((await run('collection')).content, /3\/9 species/);
});

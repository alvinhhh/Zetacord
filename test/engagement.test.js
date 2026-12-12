const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { PermissionFlagsBits: P, PermissionsBitField, MessageFlags } = require('discord.js');
const store = require('../src/engagement/store');
const feature = require('../src/engagement');

let db;
let serial;
beforeEach(() => { db = new DatabaseSync(':memory:'); store.init(db); serial = 0; });
afterEach(() => db.close());
function change(fn, { guild = 'g', user = 'alice', id = `i${++serial}`, action = 'test', now = 1000 } = {}) {
  return store.once(db, guild, id, user, action, now, fn);
}
function coins(user, value, guild = 'g') {
  store.optIn(db, guild, user, false);
  db.prepare('UPDATE engagement_members SET coins=? WHERE guild_id=? AND user_id=?').run(value, guild, user);
}
function start(id = 'draw', guild = 'g', now = 1000, count = 2) {
  return change(() => store.startGiveaway(db, guild, id, 'channel', 'announcement', 'Prize', 60, count, now), { guild, now });
}
function entry(user, id = 'draw', guild = 'g', now = 2000) {
  return change(() => store.enter(db, guild, id, user, now), { guild, user, now });
}
function interaction(subcommand, values = {}, permissions = 0n) {
  const replies = [];
  const i = { id: `interaction${++serial}`, guildId: 'g', channelId: 'channel', user: { id: 'alice', bot: false },
    guild: { id: 'g', ownerId: 'owner', members: { async fetch(value) {
      assert.ok(i.deferred, 'defer before member fetch'); const id = typeof value === 'string' ? value : value.user;
      return { id, user: { id, bot: false }, roles: { cache: new Map() } };
    } } },
    channel: { isThread: () => false }, memberPermissions: new PermissionsBitField(permissions), appPermissions: new PermissionsBitField(P.ViewChannel | P.SendMessages),
    options: { getSubcommand: () => subcommand, getUser: name => values[name] ?? null,
      getInteger: name => values[name] ?? null, getString: name => values[name] ?? null,
      getBoolean: name => values[name] ?? null, getRole: name => values[name] ?? null },
    async deferReply(options) { i.deferred = true; replies.push({ type: 'defer', ...options }); },
    async reply(options) { i.replied = true; replies.push(options); },
    async editReply(options) { replies.push(options); return { id: 'announcement' }; },
    async fetchReply() { return { id: 'announcement' }; }, replies };
  return i;
}
async function execute(name, i, context = {}) {
  await feature.commands.find(command => command.data.name === name).execute(i, { db, ...context });
  return i.replies.at(-1);
}

test('all slash schemas serialize and init can run repeatedly without resetting data', () => {
  assert.deepEqual(feature.commands.map(c => c.data.toJSON().name), ['xp', 'points', 'economy', 'giveaway']);
  coins('alice', 123);
  store.init(db);
  assert.equal(store.member(db, 'g', 'alice').coins, 123);
});

test('XP needs guild enablement and member opt in; other guilds stay isolated', () => {
  assert.equal(store.earnXP(db, 'g', 'alice', 1000), null);
  store.configureXP(db, 'g', true);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000), null);
  store.optIn(db, 'g', 'alice', true);
  assert.equal(store.earnXP(db, 'other', 'alice', 1000), null);
  assert.equal(store.earnXP(db, 'g', 'alice', 1000).xp, 15);
  assert.equal(store.member(db, 'other', 'alice').xp, 0);
});

test('XP cooldown rejects duplicates and out of order events and survives leave/rejoin', () => {
  store.configureXP(db, 'g', true, 50, 15000);
  store.optIn(db, 'g', 'alice', true);
  store.earnXP(db, 'g', 'alice', 1000);
  for (const now of [1000, 500, 15999]) assert.equal(store.earnXP(db, 'g', 'alice', now), null);
  store.optIn(db, 'g', 'alice', false); store.optIn(db, 'g', 'alice', true);
  assert.equal(store.earnXP(db, 'g', 'alice', 1001), null);
  const earned = store.earnXP(db, 'g', 'alice', 16000);
  assert.equal(earned.xp, 100); assert.equal(earned.level, 1); assert.equal(earned.previousLevel, 0);
  assert.equal(store.rank(db, 'g', 'alice').next, 400);
});

test('XP withdrawal hides leaderboard entry, retains value, and cannot earn', () => {
  store.configureXP(db, 'g', true, 100);
  for (const user of ['bob', 'alice']) { store.optIn(db, 'g', user, true); store.earnXP(db, 'g', user, 1000); }
  assert.equal(store.rank(db, 'g', 'bob').position, 2);
  store.optIn(db, 'g', 'alice', false);
  assert.deepEqual(store.leaders(db, 'g', 'xp').map(row => row.user_id), ['bob']);
  assert.equal(store.rank(db, 'g', 'alice').position, null);
  assert.equal(store.member(db, 'g', 'alice').xp, 100);
  assert.equal(store.earnXP(db, 'g', 'alice', 100000), null);
});

test('XP and balances cap safely and invalid configuration is rejected', () => {
  assert.throws(() => store.configureXP(db, 'g', true, 0), store.InputError);
  assert.throws(() => store.configureXP(db, 'g', true, 1, 1000), store.InputError);
  store.configureXP(db, 'g', true, 100); store.optIn(db, 'g', 'alice', true);
  db.prepare('UPDATE engagement_members SET xp=? WHERE guild_id=? AND user_id=?').run(store.MAX - 1, 'g', 'alice');
  assert.equal(store.earnXP(db, 'g', 'alice', 1000).xp, store.MAX);
  assert.equal(store.earnXP(db, 'g', 'alice', 100000), null);
});

test('receipts reuse results, bind actor/action, and roll back failing writes', () => {
  const first = change(() => store.adjustPoints(db, 'g', 'bob', 5), { id: 'same' });
  const again = change(() => { throw new Error('must not run'); }, { id: 'same' });
  assert.deepEqual(again, first);
  assert.equal(store.member(db, 'g', 'bob').points, 5);
  assert.throws(() => change(() => ({}), { id: 'same', user: 'bob' }), store.InputError);
  assert.throws(() => change(() => ({}), { id: 'same', action: 'other' }), store.InputError);
  assert.throws(() => change(() => { store.adjustPoints(db, 'g', 'bob', 5); throw new Error('fail'); }, { id: 'failed' }), /fail/);
  assert.equal(store.member(db, 'g', 'bob').points, 5);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_receipts WHERE interaction_id=?').get('failed').n, 0);
});

test('points adjust supports signed amounts, caps and guild-separated rankings', () => {
  change(() => store.adjustPoints(db, 'g', 'alice', 100));
  change(() => store.adjustPoints(db, 'g', 'alice', -40));
  change(() => store.adjustPoints(db, 'other', 'alice', 200), { guild: 'other' });
  assert.throws(() => change(() => store.adjustPoints(db, 'g', 'alice', -61)), store.InputError);
  assert.throws(() => change(() => store.adjustPoints(db, 'g', 'alice', store.MAX)), store.InputError);
  assert.throws(() => change(() => store.adjustPoints(db, 'g', 'alice', 0)), store.InputError);
  assert.equal(store.leaders(db, 'g', 'points')[0].value, 60);
  assert.equal(store.leaders(db, 'other', 'points')[0].value, 200);
});

test('daily/work have independent rolling cooldowns and replay-safe results', () => {
  const daily = change(() => store.claim(db, 'g', 'alice', 'daily', 1000), { id: 'daily' });
  assert.equal(daily.amount, 100);
  assert.deepEqual(change(() => store.claim(db, 'g', 'alice', 'daily', 100000000), { id: 'daily' }), daily);
  assert.throws(() => change(() => store.claim(db, 'g', 'alice', 'daily', 1001)), /Available/);
  const work = change(() => store.claim(db, 'g', 'alice', 'work', 1000));
  assert.ok(work.amount >= 20 && work.amount <= 50);
  assert.throws(() => change(() => store.claim(db, 'g', 'alice', 'work', 3600999)), /Available/);
  change(() => store.claim(db, 'g', 'alice', 'work', 3601000));
  change(() => store.claim(db, 'g', 'alice', 'daily', 1000 + store.DAY));
  assert.equal(store.member(db, 'other', 'alice').coins, 0);
});

test('pay conserves coins, is idempotent and rejects self pay, overdraft and overflow', () => {
  coins('alice', 100); coins('bob', 10);
  const transfer = () => store.pay(db, 'g', 'alice', 'bob', 60);
  change(transfer, { id: 'pay' }); change(transfer, { id: 'pay' });
  assert.equal(store.member(db, 'g', 'alice').coins, 40);
  assert.equal(store.member(db, 'g', 'bob').coins, 70);
  assert.throws(() => change(() => store.pay(db, 'g', 'alice', 'bob', 41)), /enough/);
  assert.throws(() => change(() => store.pay(db, 'g', 'alice', 'alice', 1)), store.InputError);
  assert.throws(() => change(() => store.pay(db, 'g', 'alice', 'bob', -1)), store.InputError);
  coins('bob', store.MAX);
  assert.throws(() => change(() => store.pay(db, 'g', 'alice', 'bob', 1)), /limit/);
  assert.equal(store.member(db, 'g', 'alice').coins, 40);
});

test('economy cap does not consume a daily cooldown', () => {
  coins('alice', store.MAX);
  assert.throws(() => change(() => store.claim(db, 'g', 'alice', 'daily', 1000)), /limit/);
  assert.equal(store.member(db, 'g', 'alice').daily_at, null);
});

test('shop buy debits and inventories once; unavailable/overdrawn buys leave state intact', () => {
  coins('alice', 100);
  change(() => store.stock(db, 'g', 'tea', 'Tea', 20));
  const buy = () => store.buy(db, 'g', 'alice', 'tea', 3);
  change(buy, { id: 'purchase' }); change(buy, { id: 'purchase' });
  assert.equal(store.member(db, 'g', 'alice').coins, 40);
  assert.equal(store.inventory(db, 'g', 'alice')[0].quantity, 3);
  assert.throws(() => change(() => store.buy(db, 'g', 'alice', 'tea', 3)), /enough/);
  assert.throws(() => change(() => store.buy(db, 'other', 'alice', 'tea', 1), { guild: 'other' }), /unavailable/);
  change(() => store.removeItem(db, 'g', 'tea'));
  assert.equal(store.shop(db, 'g').length, 0);
  assert.throws(() => change(() => store.buy(db, 'g', 'alice', 'tea', 1)), /unavailable/);
  assert.equal(store.inventory(db, 'g', 'alice')[0].quantity, 3);
  change(() => store.stock(db, 'g', 'tea', 'Tea cup', 5));
  change(() => store.buy(db, 'g', 'alice', 'tea', 1));
  assert.equal(store.inventory(db, 'g', 'alice')[0].name, 'Tea cup');
  assert.equal(store.member(db, 'g', 'alice').coins, 35);
});

test('shop and rewards have bounded configuration and reject invalid IDs', () => {
  assert.throws(() => store.stock(db, 'g', '../bad', 'Tea', 1), store.InputError);
  for (let index = 0; index < 25; index++) store.stock(db, 'g', `item${index}`, 'Name', 1);
  assert.throws(() => store.stock(db, 'g', 'more', 'Name', 1), /25/);
  store.stock(db, 'g', 'item0', 'Updated', 3);
  for (let index = 1; index <= 20; index++) store.reward(db, 'g', index, `role${index}`);
  assert.throws(() => store.reward(db, 'g', 21, 'role21'), /20/);
  store.reward(db, 'g', 20, 'newRole');
  store.reward(db, 'g', 20, null); store.reward(db, 'g', 21, 'role21');
  assert.equal(store.rewards(db, 'other').length, 0);
});

test('giveaway unique entries, deadline and cross-guild isolation', () => {
  start(); entry('alice'); entry('alice'); entry('bob');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_entries').get().n, 2);
  assert.throws(() => entry('eve', 'draw', 'other'), /unavailable/);
  assert.throws(() => entry('eve', 'draw', 'g', 61000), /closed/);
});

test('giveaway end is stable, selects unique entrants, and rerolls exclude all prior winners', () => {
  start(); for (const user of ['alice', 'bob', 'carol', 'dan', 'eve']) entry(user);
  const first = change(() => store.draw(db, 'g', 'draw', false, 10000));
  assert.equal(first.winners.length, 2); assert.equal(new Set(first.winners).size, 2);
  assert.deepEqual(change(() => store.draw(db, 'g', 'draw', false, 10000)), first);
  const second = change(() => store.draw(db, 'g', 'draw', true, 11000), { id: 'reroll' });
  assert.equal(second.round, 2); assert.equal(second.winners.length, 2);
  assert.ok(second.winners.every(user => !first.winners.includes(user)));
  assert.deepEqual(change(() => store.draw(db, 'g', 'draw', true, 12000), { id: 'reroll' }), second);
  const third = change(() => store.draw(db, 'g', 'draw', true, 12000));
  assert.equal(third.winners.length, 1);
  assert.throws(() => change(() => store.draw(db, 'g', 'draw', true, 13000)), /already won/);
  assert.equal(JSON.parse(store.giveaway(db, 'g', 'draw').history).length, 5);
});

test('empty giveaways end cleanly; open giveaways cannot reroll', () => {
  start(); assert.throws(() => change(() => store.draw(db, 'g', 'draw', true, 2000)), /before rerolling/);
  assert.deepEqual(change(() => store.draw(db, 'g', 'draw', false, 61000)).winners, []);
  assert.equal(store.giveaway(db, 'g', 'draw').status, 'ended');
});

test('tick finalizes overdue giveaways durably, retries delivery with backoff, and never redraws', async () => {
  start(); entry('alice');
  let calls = 0; let fail = true; const edits = [];
  const client = { user: { id: 'bot' }, guilds: { cache: new Map([['g', { id: 'g', members: { async fetch({ user }) {
    return { user: { id: user, bot: false }, roles: { cache: new Map() } };
  } } }]]) }, channels: { async fetch() {
    calls++; if (fail) throw new Error('offline');
    return { guildId: 'g', messages: { async fetch() { return { author: { id: 'bot' }, async edit(data) { edits.push(data); } }; } } };
  } } };
  await feature.tick(client, { db }, 61000);
  const original = store.giveaway(db, 'g', 'draw');
  assert.equal(original.status, 'ended'); assert.deepEqual(JSON.parse(original.winners), ['alice']);
  assert.equal(original.displayed_version, 0); assert.equal(original.delivery_at, 121000);
  await feature.tick(client, { db }, 120999); assert.equal(calls, 1);
  fail = false; store.init(db);
  await feature.tick(client, { db }, 121000);
  assert.equal(edits.length, 1); assert.deepEqual(edits[0].components, []);
  assert.deepEqual(edits[0].allowedMentions, { parse: [] });
  assert.equal(store.giveaway(db, 'g', 'draw').displayed_version, original.version);
  await feature.tick(client, { db }, 122000); assert.equal(edits.length, 1);
  assert.equal(store.giveaway(db, 'g', 'draw').winners, original.winners);
});

test('tick honors configured guild scope and drops overlapping tick calls', async () => {
  start('draw', 'g'); start('draw', 'other');
  let release; const wait = new Promise(resolve => { release = resolve; }); let calls = 0;
  const client = { user: { id: 'bot' }, channels: { async fetch() { calls++; await wait; throw new Error('offline'); } } };
  const first = feature.tick(client, { db, config: { server: { id: 'g' } } }, 61000);
  await feature.tick(client, { db }, 61000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls, 1); release(); await first;
  assert.equal(store.giveaway(db, 'other', 'draw').status, 'open');
});

test('manual end reports a pending announcement while a failed edit is backing off', async () => {
  start(); entry('alice');
  const client = { user: { id: 'bot' }, channels: { async fetch() { throw new Error('offline'); } } };
  const i = interaction('end', { id: 'draw' }, P.ManageGuild); i.client = client;
  assert.match((await execute('giveaway', i)).content, /Announcement update pending/);
  const attempts = store.giveaway(db, 'g', 'draw').delivery_attempts;
  const repeated = interaction('end', { id: 'draw' }, P.ManageGuild); repeated.client = client;
  assert.match((await execute('giveaway', repeated)).content, /Announcement update pending/);
  assert.equal(store.giveaway(db, 'g', 'draw').delivery_attempts, attempts);
});

test('staff commands enforce runtime permissions and keep denial private', async () => {
  const i = interaction('adjust', { member: { id: 'bob' }, amount: 500 });
  const reply = await execute('points', i);
  assert.match(reply.content, /Manage Server/);
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(store.member(db, 'g', 'bob').points, 0);
  const denied = interaction('start', { prize: 'Prize', minutes: 10 });
  const deniedReply = await execute('giveaway', denied);
  assert.equal(deniedReply.flags, MessageFlags.Ephemeral);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_giveaways').get().n, 0);
});

test('point adjustment defers before fetch and repeated command is idempotent', async () => {
  const i = interaction('adjust', { member: { id: 'bob' }, amount: 5 }, P.ManageGuild);
  await execute('points', i); await execute('points', i);
  assert.equal(i.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(store.member(db, 'g', 'bob').points, 5);
});

test('economy commands reject bots and nonmembers as recipients', async () => {
  coins('alice', 100);
  const bot = interaction('pay', { member: { id: 'bob', bot: true }, amount: 1 });
  assert.match((await execute('economy', bot)).content, /person/);
  const missing = interaction('pay', { member: { id: 'bob' }, amount: 1 });
  missing.guild.members.fetch = async () => { throw Object.assign(new Error('unknown'), { code: 10007 }); };
  assert.match((await execute('economy', missing)).content, /not in this server/);
  assert.equal(store.member(db, 'g', 'alice').coins, 100);
});

test('giveaway start posts publicly only after channel permission checks and persists its reply ID', async () => {
  const denied = interaction('start', { prize: 'Prize', minutes: 1 }, P.ManageGuild);
  assert.match((await execute('giveaway', denied)).content, /post in this channel/);
  assert.equal(denied.replies[0].flags, MessageFlags.Ephemeral);
  const i = interaction('start', { prize: '@everyone **Prize**', minutes: 1 }, P.ManageGuild | P.ViewChannel | P.SendMessages);
  await execute('giveaway', i);
  assert.equal(i.replies[0].flags, undefined);
  const row = store.giveaway(db, 'g', i.id);
  assert.equal(row.message_id, 'announcement'); assert.equal(row.displayed_version, 1);
  const display = i.replies.at(-1);
  assert.equal(display.components[0].components[0].data.custom_id, `eng:giveaway:${i.id}`);
  assert.deepEqual(display.allowedMentions, { parse: [] });
  assert.ok(!display.content.includes('@everyone'));
});

test('giveaway components reject copied controls and duplicate real clicks create only one entry', async () => {
  start();
  function button(messageId) {
    const i = interaction('');
    return Object.assign(i, { customId: 'eng:giveaway:draw', message: { id: messageId, author: { id: 'bot' } }, client: { user: { id: 'bot' } } });
  }
  const spoof = button('copied');
  assert.equal(await feature.component(spoof, { db }), true);
  assert.match(spoof.replies.at(-1).content, /unavailable/);
  // Recreate a live giveaway instead of relying on a historical timestamp.
  db.prepare('UPDATE engagement_giveaways SET ends_at=? WHERE guild_id=? AND giveaway_id=?').run(Date.now() + 60000, 'g', 'draw');
  const real = button('announcement'); await feature.component(real, { db }); await feature.component(button('announcement'), { db });
  assert.equal(real.replies[0].flags, MessageFlags.Ephemeral);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM engagement_entries').get().n, 1);
  assert.equal(await feature.component({ customId: 'other' }, { db }), false);
});

test('message hook ignores bots, webhooks, empty, stale, future, system and other-guild messages', async () => {
  store.configureXP(db, 'g', true, 100); store.optIn(db, 'g', 'alice', true);
  const base = { guild: { id: 'g' }, author: { id: 'alice' }, content: 'Hi', createdTimestamp: Date.now() };
  for (const patch of [{ author: { id: 'alice', bot: true } }, { webhookId: 'hook' }, { content: ' ' },
    { system: true }, { guild: null }, { guild: { id: 'other' } }, { createdTimestamp: Date.now() - 300001 }, { createdTimestamp: Date.now() + 60000 }]) {
    await feature.message({ ...base, ...patch }, { db });
  }
  assert.equal(store.member(db, 'g', 'alice').xp, 0);
  await feature.message(base, { db }); await feature.message(base, { db });
  assert.equal(store.member(db, 'g', 'alice').xp, 100);
});

function rewardGuild({ privileged = false, unsafeOverwrite = false } = {}) {
  const added = [];
  const guild = { id: 'g', ownerId: 'owner' };
  const role = { id: 'role', guild, managed: false, permissions: new PermissionsBitField(privileged ? P.Administrator : P.SendMessages) };
  const bot = { permissions: new PermissionsBitField(P.ManageRoles), roles: { highest: { comparePositionTo: () => 1 } } };
  const member = { roles: { cache: new Map(), async add(value) { added.push(value.id); member.roles.cache.set(value.id, value); } } };
  guild.members = { me: bot, async fetch() { return member; } };
  guild.roles = { async fetch() { return role; } };
  guild.channels = { async fetch() { return new Map([['c', { permissionOverwrites: { cache: new Map(unsafeOverwrite ? [['role', { allow: new PermissionsBitField(P.ManageMessages) }]] : []) } }]]); } };
  return { guild, role, added, member };
}

test('XP rewards recheck privileged role and channel overwrites at assignment time', async () => {
  store.configureXP(db, 'g', true, 100, 15000); store.optIn(db, 'g', 'alice', true); store.reward(db, 'g', 1, 'role');
  let warnings = 0; const context = { db, logger: { warn() { warnings++; } } };
  const unsafe = rewardGuild({ privileged: true });
  await feature.message({ guild: unsafe.guild, author: { id: 'alice' }, content: 'Hi', createdTimestamp: Date.now() - 30000 }, context);
  assert.equal(unsafe.added.length, 0);
  const overwrite = rewardGuild({ unsafeOverwrite: true });
  await feature.message({ guild: overwrite.guild, author: { id: 'alice' }, content: 'Hi', createdTimestamp: Date.now() - 15000 }, context);
  assert.equal(overwrite.added.length, 0);
  const safe = rewardGuild();
  await feature.message({ guild: safe.guild, author: { id: 'alice' }, content: 'Hi', createdTimestamp: Date.now() }, context);
  assert.deepEqual(safe.added, ['role']); assert.equal(warnings, 2);
});

test('maximum shop and inventory pages fit Discord content limits with escaped names', async () => {
  coins('alice', 1000);
  for (let index = 0; index < 25; index++) {
    const id = `item${index}`.padEnd(24, 'x');
    change(() => store.stock(db, 'g', id, '*'.repeat(60), 1));
    change(() => store.buy(db, 'g', 'alice', id, 1));
  }
  for (const page of [1, 2, 3]) {
    const shop = await execute('economy', interaction('shop', { page }));
    const inventory = await execute('economy', interaction('inventory', { page }));
    assert.ok(shop.content.length < 2000, `shop page ${page}: ${shop.content.length}`);
    assert.ok(inventory.content.length < 2000, `inventory page ${page}: ${inventory.content.length}`);
  }
});

test('balance, rewards and transfers report actual grouped balances and private claim timers', async () => {
  coins('alice', 12500);
  const daily = interaction('daily');
  const result = await execute('economy', daily, { config: { client: { color: '#123abc' } } });
  assert.equal(result.embeds[0].color, 0x123abc);
  assert.equal(daily.replies[0].flags, MessageFlags.Ephemeral);
  assert.deepEqual(result.allowedMentions, { parse: [] });
  assert.match(result.embeds[0].fields[0].value, /12,600 coins/);
  const reset = Math.ceil((store.member(db, 'g', 'alice').daily_at + store.DAY) / 1000);
  assert.equal(result.embeds[0].fields[1].value, `<t:${reset}:R>`);
  assert.match((await execute('economy', interaction('daily'))).content, /Available <t:\d+:R>/);
  const balance = await execute('economy', interaction('balance'));
  assert.equal(balance.embeds[0].fields[0].value, `Available <t:${reset}:R>`);
  assert.equal(balance.embeds[0].fields[1].value, 'Ready now');
  const viewer = interaction('balance', { member: { id: 'alice' } }); viewer.user.id = 'bob';
  assert.equal((await execute('economy', viewer)).embeds[0].fields, undefined);
  const pay = interaction('pay', { member: { id: 'bob' }, amount: 1100 });
  const sent = await execute('economy', pay);
  assert.match(sent.embeds[0].description, /1,100 coins.*<@bob>/);
  assert.equal(sent.embeds[0].fields[0].value, '11,500 coins');
  assert.deepEqual(sent.allowedMentions, { parse: [] });
  assert.deepEqual(await execute('economy', pay), sent);
  assert.equal(store.member(db, 'g', 'bob').coins, 1100);
  assert.match((await execute('economy', interaction('leaderboard'))).embeds[0].description, /#1.*alice.*11,500\n?.*[\s\S]*#2.*bob.*1,100/);
});

test('empty boards and inventory have actionable next steps without implicitly enrolling anyone', async () => {
  for (const [name, hint] of [['points', /points adjust/], ['xp', /xp enroll/], ['economy', /economy daily/]]) {
    const payload = await execute(name, interaction('leaderboard'));
    assert.match(payload.embeds[0].description, hint);
  }
  assert.match((await execute('economy', interaction('inventory'))).content, /economy shop/);
  assert.equal(db.prepare('SELECT count(*) AS n FROM engagement_members').get().n, 0);
});

test('near-cap balances explain the full work range without claiming coins', async () => {
  coins('alice', store.MAX - 28);
  const balance = (await execute('economy', interaction('balance'))).embeds[0];
  assert.match(balance.fields[0].value, /room for 100 coins/);
  assert.match(balance.fields[1].value, /20–50.*28/);
  assert.equal(store.member(db, 'g', 'alice').work_at, null);
  assert.equal(store.progress({ xp: 29, level: 0, next: 100 }).percent, 29);
});

test('choosing rank colors previews only an enrolled member’s own card', async () => {
  const cards = require('../src/personalization'); cards.init(db);
  const style = async () => {
    const i = interaction('style', { background: '#1a1b1c', accent: '#9DDCDC' });
    i.member = { id: 'alice', displayName: 'Player' };
    await cards.commands[0].execute(i, { db });
    return i.replies[0];
  };
  const hidden = await style();
  assert.equal(hidden.files, undefined);
  assert.match(hidden.content, /xp enroll/);
  assert.equal(store.member(db, 'g', 'alice').opted_in, 0);
  store.optIn(db, 'g', 'alice', true);
  store.adjustXP(db, 'g', 'alice', 1250);
  const preview = await style();
  assert.equal(preview.flags, MessageFlags.Ephemeral);
  assert.match(preview.files[0].description, /Rank 1.*Level 3.*1,250 XP.*350 XP/);
  assert.deepEqual(preview.allowedMentions, { parse: [] });
});

test('rank and welcome PNGs retain margins, level-relative fill and legible progress with matching colors', async () => {
  const { createCanvas, loadImage } = require('@napi-rs/canvas');
  const cards = require('../src/personalization');
  cards.init(db);
  const style = { background: '#000000', accent: '#000000' };
  const name = '👩🏽‍🚀漢W'.repeat(9);
  const read = async (buffer, height) => {
    const img = await loadImage(buffer);
    assert.deepEqual([img.width, img.height], [800, height]);
    const ctx = createCanvas(800, height).getContext('2d');
    ctx.drawImage(img, 0, 0);
    const edge = ctx.getImageData(779, 0, 21, height).data;
    assert.ok(edge.every((value, index) => index % 4 === 3 || !value));
    return (x, y) => ctx.getImageData(x, y, 1, 1).data[0];
  };
  const half = await read(cards.renderCard(name, { level: 1, next: 400, xp: 250, position: 1234567 }, style), 256);
  assert.ok(half(398, 213) > 240 && half(402, 213) < 80);
  assert.equal(half(38, 204), 0);
  const full = await read(cards.renderCard('W'.repeat(32), { level: 3162, next: 100 * 3163 ** 2, xp: store.MAX, position: 1 }, style), 256);
  assert.ok(full(752, 213) > 240);
  db.prepare('INSERT INTO welcome_styles VALUES(?,?,?)').run('g', style.background, style.accent);
  const welcome = cards.welcomeCard(db, { displayName: name, guild: { id: 'g', name: 'W'.repeat(100), memberCount: 12345 } });
  await read(welcome.attachment, 240);
  assert.match(welcome.description, /joined W/);
});

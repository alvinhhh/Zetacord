const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { PermissionFlagsBits: P, PermissionsBitField } = require('discord.js');
const store = require('../src/engagement/store');
const draws = require('../src/engagement/giveaways');
const { sample } = require('../src/engagement/giveaway-sampling');
const feature = require('../src/engagement');

let db; let serial;
beforeEach(() => { db = new DatabaseSync(':memory:'); store.init(db); serial = 0; });
afterEach(() => db.close());
function start(options = {}, count = 20) {
  store.transaction(db, () => store.startGiveaway(db, 'g', 'draw', 'channel', 'announcement', 'Prize', 60, count, 1000, options));
}
function enter(user, roles = ['123']) { store.transaction(db, () => store.enter(db, 'g', 'draw', user, 2000, roles)); }
function request(reroll = false, now = 3000) {
  const id = `request${++serial}`;
  const result = store.once(db, 'g', id, 'staff', `giveaway:${reroll ? 'reroll' : 'end'}`, now,
    () => draws.request(db, 'g', 'draw', reroll, id, now));
  return { id, result };
}
function member(id, roles = [], bot = false) { return { user: { id, bot }, roles: { cache: new Map(roles.map(role => [role, {}])) } }; }
function guild(outcomes = {}) {
  const seen = [];
  return { id: 'g', seen, members: { cache: new Map(), async fetch(options) {
    assert.deepEqual(options, { user: options.user, force: true, cache: false }); seen.push(options.user);
    const value = outcomes[options.user];
    if (value instanceof Error) throw value;
    if (typeof value === 'function') return value(options.user);
    return value ?? member(options.user);
  } } };
}
function client(server) {
  const edits = [];
  return { guilds: { cache: new Map([['g', server]]) }, user: { id: 'bot' }, edits, channels: { async fetch() {
    return { guildId: 'g', messages: { async fetch() { return { author: { id: 'bot' }, async edit(data) { edits.push(data); } }; } } };
  } } };
}
const absent = () => Object.assign(new Error('unknown member'), { code: 10007 });

test('new draws exclude departed, stale cached, bot and role-lost entrants using fresh member data', async () => {
  start({ requiredRole: '123' });
  for (const user of ['valid', 'left', 'lost-role', 'bot']) enter(user);
  const server = guild({ valid: member('valid', ['123']), left: absent(), 'lost-role': member('lost-role'), bot: member('bot', ['123'], true) });
  server.members.cache.set('left', member('left', ['123']));
  server.members.cache.set('lost-role', member('lost-role', ['123']));
  const pending = request(); assert.equal(store.giveaway(db, 'g', 'draw').status, 'drawing');
  assert.throws(() => enter('late'), /closed/);
  await draws.perform(client(server), { db }, 'g', 'draw', 3000);
  assert.deepEqual(JSON.parse(store.giveaway(db, 'g', 'draw').winners), ['valid']);
  assert.equal(server.seen.length, 4); assert.equal(draws.receipt(db, 'g', pending.id).round, 1);
  assert.equal(draws.job(db, 'g', 'draw'), undefined);
});

test('uncertain lookups postpone the entire pool, persist backoff, and recheck everyone after recovery', async () => {
  start({}, 2); for (const user of ['alice', 'bob', 'carol']) enter(user);
  const outcomes = { alice: member('alice'), bob: Object.assign(new Error('missing permission'), { code: 50013 }), carol: member('carol') };
  const server = guild(outcomes); const pending = request();
  await draws.perform(client(server), { db }, 'g', 'draw', 3000);
  let row = store.giveaway(db, 'g', 'draw');
  assert.equal(row.status, 'drawing'); assert.equal(row.round, 0); assert.equal(row.winners, '[]'); assert.equal(row.history, '[]');
  assert.equal(draws.receipt(db, 'g', pending.id).pending, true);
  assert.equal(draws.job(db, 'g', 'draw').next_at, 63000);
  const requests = server.seen.length;
  await draws.perform(client(server), { db }, 'g', 'draw', 62999); assert.equal(server.seen.length, requests);
  outcomes.alice = absent(); outcomes.bob = member('bob');
  await draws.perform(client(server), { db }, 'g', 'draw', 63000);
  row = store.giveaway(db, 'g', 'draw'); assert.equal(row.status, 'ended');
  assert.deepEqual(new Set(JSON.parse(row.winners)), new Set(['bob', 'carol']));
  assert.equal(server.seen.filter(id => id === 'alice').length, 2);
});

test('empty or partial member responses are uncertainty, not an exclusion or a draw', async () => {
  for (const value of [{ user: { id: 'alice' } }, { user: { id: 'alice', bot: false } }, { user: { id: 'wrong', bot: false } }]) {
    const server = guild({ alice: value });
    await assert.rejects(() => draws.verify(server, ['alice'], '123', null));
  }
});

test('reroll checks current eligibility, excludes every previous winner, and preserves the posted result while uncertain', async () => {
  start({ requiredRole: '123' }, 1); for (const user of ['past', 'valid', 'lost']) enter(user);
  store.transaction(db, () => store.draw(db, 'g', 'draw', false, 3000, new Map([['past', 1]])));
  const before = { ...store.giveaway(db, 'g', 'draw') };
  const outcomes = { valid: Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' }), lost: member('lost') };
  const server = guild(outcomes); const pending = request(true, 4000);
  await draws.perform(client(server), { db }, 'g', 'draw', 4000);
  assert.deepEqual({ ...store.giveaway(db, 'g', 'draw') }, before);
  assert.ok(!server.seen.includes('past'));
  outcomes.valid = member('valid', ['123']);
  await draws.perform(client(server), { db }, 'g', 'draw', 64000);
  assert.deepEqual(draws.receipt(db, 'g', pending.id).winners, ['valid']);
  assert.deepEqual(JSON.parse(store.giveaway(db, 'g', 'draw').history), ['past', 'valid']);
});

test('a verified reroll with no eligible members leaves winners and round unchanged', async () => {
  start({}, 1); enter('past'); enter('left');
  store.transaction(db, () => store.draw(db, 'g', 'draw', false, 3000, new Map([['past', 1]])));
  const before = { ...store.giveaway(db, 'g', 'draw') }; const pending = request(true, 4000);
  await draws.perform(client(guild({ left: absent() })), { db }, 'g', 'draw', 4000);
  assert.deepEqual({ ...store.giveaway(db, 'g', 'draw') }, before);
  assert.match(draws.receipt(db, 'g', pending.id).error, /no eligible/);
  assert.equal(draws.job(db, 'g', 'draw'), undefined);
});

test('multiple requests share one pending job; cancel during verification prevents a late commit', async () => {
  start({}, 1); enter('alice'); const first = request(); const second = request();
  assert.equal(first.result.jobId, second.result.jobId);
  const server = guild({ alice: async () => {
    store.transaction(db, () => store.updateGiveaway(db, 'g', 'draw', 'cancel', 4000)); return member('alice');
  } });
  await draws.perform(client(server), { db }, 'g', 'draw', 3000);
  const row = store.giveaway(db, 'g', 'draw');
  assert.equal(row.status, 'cancelled'); assert.equal(row.round, 0); assert.equal(row.winners, '[]');
  assert.match(draws.receipt(db, 'g', first.id).error, /cancelled/); assert.match(draws.receipt(db, 'g', second.id).error, /cancelled/);
});

test('job completion updates joined receipts and cannot redraw on a replay or overlapping worker', async () => {
  start({}, 1); enter('alice'); const first = request(); const second = request();
  let release; const wait = new Promise(resolve => { release = resolve; });
  const server = guild({ alice: async () => { await wait; return member('alice'); } });
  const running = draws.perform(client(server), { db }, 'g', 'draw', 3000);
  assert.equal(await draws.perform(client(server), { db }, 'g', 'draw', 3000), false);
  release(); await running;
  assert.deepEqual(draws.receipt(db, 'g', first.id), draws.receipt(db, 'g', second.id));
  const again = store.once(db, 'g', first.id, 'staff', 'giveaway:end', 5000, () => { throw new Error('must not execute'); });
  assert.equal(again.round, 1); assert.equal(store.giveaway(db, 'g', 'draw').round, 1);
});

test('scheduled jobs retry after reopening SQLite and keep the final result after announcement failure', async () => {
  const directory = mkdtempSync(join(tmpdir(), 'zetacord-draw-'));
  const path = join(directory, 'giveaway.sqlite'); let disk = new DatabaseSync(path);
  try {
    store.init(disk); store.startGiveaway(disk, 'g', 'draw', 'channel', 'announcement', 'Prize', 60, 1, 1000);
    store.enter(disk, 'g', 'draw', 'alice', 2000);
    const outcomes = { alice: new Error('offline') }; const server = guild(outcomes); const bot = client(server);
    await feature.tick(bot, { db: disk }, 61000);
    assert.equal(store.giveaway(disk, 'g', 'draw').round, 0); assert.equal(draws.job(disk, 'g', 'draw').attempts, 1);
    disk.close(); disk = new DatabaseSync(path); store.init(disk); outcomes.alice = member('alice');
    bot.channels.fetch = async () => { throw new Error('announcement unavailable'); };
    await feature.tick(bot, { db: disk }, 121000);
    const result = store.giveaway(disk, 'g', 'draw'); assert.deepEqual(JSON.parse(result.winners), ['alice']);
    assert.equal(result.round, 1); assert.equal(result.status, 'ended'); assert.equal(draws.job(disk, 'g', 'draw'), undefined);
    await feature.tick(bot, { db: disk }, 181000); assert.equal(store.giveaway(disk, 'g', 'draw').winners, result.winners);
  } finally { disk.close(); rmSync(directory, { recursive: true, force: true }); }
});

test('legacy completed draws remain unchanged and repeated end needs no Discord lookup', () => {
  start({}, 1); enter('alice'); store.transaction(db, () => store.draw(db, 'g', 'draw', false, 3000));
  const before = { ...store.giveaway(db, 'g', 'draw') }; const result = request(false, 4000);
  assert.equal(result.result.pending, undefined); assert.deepEqual(result.result.winners, ['alice']);
  assert.deepEqual({ ...store.giveaway(db, 'g', 'draw') }, before); assert.equal(draws.job(db, 'g', 'draw'), undefined);
});

test('bonus role weights come from fresh roles, stay bounded and cannot bypass required roles', async () => {
  start({ requiredRole: '123', bonusRole: '456', bonusWeight: 7 });
  assert.equal(store.giveawayWeight(db, 'g', 'draw').weight, 7);
  const server = guild({ bonus: member('bonus', ['123', '456']), normal: member('normal', ['123']), missing: member('missing', ['456']) });
  const weights = await draws.verify(server, ['bonus', 'normal', 'missing'], '123', store.giveawayWeight(db, 'g', 'draw'));
  assert.deepEqual([...weights], [['bonus', 7], ['normal', 1]]);
  const temp = new DatabaseSync(':memory:'); store.init(temp);
  try {
    for (const options of [{ bonusWeight: 3 }, { bonusRole: '456', bonusWeight: 0 }, { bonusRole: '456', bonusWeight: 1.5 }, { bonusRole: '456', bonusWeight: 101 }])
      assert.throws(() => store.startGiveaway(temp, 'g', 'x', 'c', 'm', 'Prize', 60, 1, 1000, options), store.InputError);
  } finally { temp.close(); }
});

test('weighted sampling covers exact ticket boundaries without replacement and within safe integer bounds', () => {
  const entries = [{ user: 'a', weight: 1 }, { user: 'b', weight: 3 }, { user: 'c', weight: 2 }];
  for (const [ticket, expected] of [[0, 'a'], [1, 'b'], [3, 'b'], [4, 'c'], [5, 'c']]) assert.deepEqual(sample(entries, 1, max => { assert.equal(max, 6); return ticket; }), [expected]);
  const tickets = [1, 2]; const totals = [];
  assert.deepEqual(sample(entries, 2, max => { totals.push(max); return tickets.shift(); }), ['b', 'c']);
  assert.deepEqual(totals, [6, 3]); assert.equal(entries.length, 3);
  assert.equal(new Set(sample(entries, 20, () => 0)).size, 3);
  const maximum = Array.from({ length: 10000 }, (_, index) => ({ user: String(index), weight: 100 }));
  assert.deepEqual(sample(maximum, 1, total => { assert.equal(total, 1000000); return total - 1; }), ['9999']);
  for (const weight of [0, 1.5, 101, Number.MAX_SAFE_INTEGER]) assert.throws(() => sample([{ user: 'a', weight }], 1), RangeError);
});

test('public bonus options persist at creation and remain Manage Server protected', async () => {
  const command = feature.commands.find(c => c.data.name === 'giveaway'); const schema = command.data.toJSON();
  assert.ok(schema.options.length <= 25);
  for (const name of ['start', 'wizard']) assert.ok(schema.options.find(option => option.name === name).options.some(option => option.name === 'bonus-role'));
  const replies = []; const values = { prize: 'Prize', minutes: 1, 'bonus-role': { id: '456' }, 'bonus-weight': 5 };
  const i = { id: 'start', guildId: 'g', channelId: 'channel', user: { id: 'staff' }, guild: { id: 'g' }, channel: { isThread: () => false },
    memberPermissions: new PermissionsBitField(P.ManageGuild | P.ViewChannel | P.SendMessages), appPermissions: new PermissionsBitField(P.ViewChannel | P.SendMessages),
    options: { getSubcommand: () => 'start', getString: key => values[key] ?? null, getInteger: key => values[key] ?? null, getRole: key => values[key] ?? null },
    async deferReply() { i.deferred = true; }, async fetchReply() { return { id: 'announcement' }; }, async editReply(data) { replies.push(data); }, async reply(data) { replies.push(data); } };
  await command.execute(i, { db }); assert.equal(store.giveawayWeight(db, 'g', 'start').weight, 5);
  assert.match(replies.at(-1).content, /weight 5/);
  i.id = 'denied'; i.deferred = false; i.memberPermissions = new PermissionsBitField(0n); await command.execute(i, { db });
  assert.match(replies.at(-1).content, /Manage Server/); assert.equal(store.giveaway(db, 'g', 'denied'), undefined);
});

test('manual end reports pending uncertainty, then the scheduler completes its receipt without a second request', async () => {
  start({ requiredRole: '123' }, 1); enter('alice');
  const outcomes = { alice: new Error('offline') }; const server = guild(outcomes); const bot = client(server); const replies = [];
  const i = { id: 'manual-end', guildId: 'g', guild: server, client: bot, user: { id: 'staff' },
    memberPermissions: new PermissionsBitField(P.ManageGuild), options: { getSubcommand: () => 'end', getString: () => 'draw' },
    async deferReply() { i.deferred = true; }, async editReply(data) { replies.push(data); }, async reply(data) { replies.push(data); } };
  const command = feature.commands.find(c => c.data.name === 'giveaway');
  await command.execute(i, { db }); assert.match(replies.at(-1).content, /Eligibility check pending/);
  assert.match(replies.at(-1).content, /Automatic retry <t:\d+:R>/);
  assert.equal(store.giveaway(db, 'g', 'draw').round, 0);
  outcomes.alice = member('alice', ['123']);
  await feature.tick(bot, { db }, draws.job(db, 'g', 'draw').next_at);
  assert.deepEqual(draws.receipt(db, 'g', i.id).winners, ['alice']);
  await command.execute(i, { db }); assert.match(replies.at(-1).content, /Draw 1/);
  assert.equal(store.giveaway(db, 'g', 'draw').round, 1);
});

test('message reroll helper checks fresh operator permissions and reuses the verified draw path', async () => {
  start({ requiredRole: '123' }, 1); enter('past'); enter('valid');
  store.transaction(db, () => store.draw(db, 'g', 'draw', false, 3000, new Map([['past', 1]])));
  const actor = member('staff'); actor.permissions = new PermissionsBitField(P.ManageGuild);
  const server = guild({ staff: actor, valid: member('valid', ['123']) });
  const i = { id: 'menu', guildId: 'g', channelId: 'channel', targetId: 'announcement', guild: server,
    client: client(server), user: { id: 'staff' }, deferred: true, memberPermissions: new PermissionsBitField(0n) };
  const payload = await feature.rerollMessage(i, { db });
  assert.match(payload.content, /Draw 2/); assert.deepEqual(payload.allowedMentions, { parse: [] });
  assert.match(payload.content, /Reroll excludes all previous winners/);
  assert.match(payload.content, /Winner.*<@valid>/);
  assert.doesNotMatch(payload.content, /<@past>/);
  assert.deepEqual(JSON.parse(store.giveaway(db, 'g', 'draw').winners), ['valid']);
  assert.deepEqual(server.seen, ['staff', 'valid']);
  await feature.rerollMessage(i, { db }); assert.equal(store.giveaway(db, 'g', 'draw').round, 2);
});

test('message reroll helper rejects foreign targets, stale permissions and uncertain operator lookups', async () => {
  start({}, 1); enter('past'); store.transaction(db, () => store.draw(db, 'g', 'draw', false, 3000));
  const actor = member('staff'); actor.permissions = new PermissionsBitField(0n);
  const outcomes = { staff: actor }; const server = guild(outcomes);
  const i = { id: 'menu', guildId: 'g', channelId: 'channel', targetId: 'announcement', guild: server,
    client: client(server), user: { id: 'staff' }, deferred: true, memberPermissions: new PermissionsBitField(P.ManageGuild) };
  await assert.rejects(() => feature.rerollMessage({ ...i, channelId: 'other' }, { db }), /not a stored giveaway/);
  assert.equal(server.seen.length, 0);
  await assert.rejects(() => feature.rerollMessage(i, { db }), /Manage Server/);
  outcomes.staff = new Error('offline'); await assert.rejects(() => feature.rerollMessage(i, { db }), /could not be verified/);
  assert.equal(draws.job(db, 'g', 'draw'), undefined); assert.equal(store.giveaway(db, 'g', 'draw').round, 1);
});

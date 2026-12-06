'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { randomBytes } = require('node:crypto');
const outbox = require('../src/moderation/case-outbox');
const { recordAction, exclusive } = require('../src/moderation/service');
const { createStore } = require('../src/moderation/store');

const GUILD = '100000000000000001';
const OTHER = '100000000000000002';
const USER = '100000000000000003';
const CHANNEL = '100000000000000004';
function record(extra = {}) {
  return { serverID: GUILD, userID: USER, userName: 'Member', moderatorID: OTHER,
    mod: 'Moderator', type: 'Kick', reason: 'Test reason', createdAt: new Date('2026-12-06T00:00:00Z'), ...extra };
}
function fixture(t) {
  const db = new DatabaseSync(':memory:'); outbox.init(db); t.after(() => db.close());
  const records = new Map();
  const store = {
    async append(value) { records.set(String(value._id), value); },
    async clearHistory(guildID, userID) {
      for (const [id, value] of records) if (value.serverID === guildID && value.userID === userID) records.delete(id);
    },
  };
  const guild = { id: GUILD };
  const context = { db, moderationStore: store, config: { server: {}, channel: {} },
    client: { guilds: { cache: new Map([[GUILD, guild], [OTHER, { id: OTHER }]]) } } };
  return { db, store, records, guild, context };
}
const pending = db => db.prepare('SELECT * FROM moderation_case_outbox ORDER BY created,id').all();
const later = () => Date.now() + 24 * 60 * 60_000;
const nextTurn = () => new Promise(resolve => setImmediate(resolve));

test('completed Discord cases are queued before append and acknowledged cases leave no queue row', async t => {
  const f = fixture(t); let saved;
  f.store.append = async value => {
    assert.equal(pending(f.db).length, 1);
    assert.equal(pending(f.db)[0].id, value._id);
    assert.ok(value.createdAt instanceof Date); saved = value;
  };
  assert.equal(await recordAction(f.store, f.guild, f.context, record()), '');
  assert.match(saved._id, /^[a-f0-9]{24}$/);
  assert.equal(pending(f.db).length, 0);
});

test('failed history writes survive a database reopen with the same case ID and content', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'zetacord-outbox-'));
  const file = join(directory, 'cases.sqlite'); let db = new DatabaseSync(file);
  t.after(() => { db.close(); rmSync(directory, { recursive: true, force: true }); });
  const store = { async append() { throw new Error('Unavailable'); } };
  const context = { db, moderationStore: store, config: { channel: {}, server: { id: GUILD } },
    client: { guilds: { cache: new Map([[GUILD, { id: GUILD }]]) } } };
  const warning = await recordAction(store, { id: GUILD }, context, record());
  assert.match(warning, /saved locally and will be retried/);
  const id = pending(db)[0].id;
  assert.equal(pending(db)[0].attempts, 1);
  db.close(); db = new DatabaseSync(file); context.db = db;
  let saved;
  store.append = async value => { saved = value; };
  assert.deepEqual(await outbox.flush(context, { now: later() }), { delivered: 1, failed: 0 });
  assert.equal(saved._id, id); assert.equal(saved.reason, 'Test reason');
  assert.equal(saved.createdAt.toISOString(), '2026-12-06T00:00:00.000Z');
  assert.equal(pending(db).length, 0);
});

test('Mongo appends upsert queued IDs so a lost acknowledgement cannot duplicate a case', async t => {
  const f = fixture(t); const documents = new Map(); const calls = []; let loseReply = true;
  const model = {
    findOneAndUpdate(filter, update, options) {
      calls.push({ filter, update, options });
      return { lean() { return this; }, async exec() {
        const key = `${filter.serverID}:${filter._id}`;
        if (!documents.has(key)) documents.set(key, update.$setOnInsert);
        if (loseReply) { loseReply = false; throw new Error('Write committed but acknowledgement lost'); }
        return documents.get(key);
      } };
    },
    async create() { throw new Error('Queued cases must use their stable ID'); },
  };
  const store = createStore({ readyState: 1, models: {}, model() { return model; } }, require('mongoose'));
  f.context.moderationStore = store;
  assert.match(await recordAction(store, f.guild, f.context, record()), /saved locally/);
  const id = pending(f.db)[0].id;
  assert.equal(documents.size, 1);
  assert.deepEqual(await outbox.flush(f.context, { now: later() }), { delivered: 1, failed: 0 });
  assert.equal(documents.size, 1); assert.equal(pending(f.db).length, 0);
  assert.deepEqual(calls.map(call => call.filter), Array(2).fill({ _id: id, serverID: GUILD, userID: USER }));
  assert.ok(calls.every(call => call.options.upsert === true && call.options.setDefaultsOnInsert === false));
});

test('injected append-only stores keep working without a local database', async () => {
  let saved;
  const context = { config: { channel: {} } };
  assert.equal(await recordAction({ async append(value) { saved = value; } }, { id: GUILD }, context, record()), '');
  assert.equal(saved.type, 'Kick');
});

test('a failed local enqueue falls back to Mongo with a preassigned stable ID', async () => {
  let saved;
  const context = { db: { exec() { throw new Error('Private disk error'); } }, config: { channel: {} } };
  const warning = await recordAction({ async append(value) { saved = value; } }, { id: GUILD }, context, record());
  assert.equal(warning, ''); assert.match(saved._id, /^[a-f0-9]{24}$/);
});

test('failed local and Mongo writes report an unsaved case without exposing storage errors', async () => {
  let appends = 0;
  const context = { db: { exec() { throw new Error('Private disk error'); } }, config: { channel: {} } };
  const warning = await recordAction({ async append() { appends++; throw new Error('Private Mongo error'); } },
    { id: GUILD }, context, record());
  assert.match(warning, /action completed, but its case could not be saved/);
  assert.doesNotMatch(warning, /Private/); assert.equal(appends, 1);
});

test('an uncertain SQLite insert and direct Mongo fallback retain one shared retry ID', async t => {
  const f = fixture(t); const inserted = []; const appended = [];
  f.context.db = {
    exec: sql => f.db.exec(sql),
    prepare(sql) {
      const statement = f.db.prepare(sql);
      if (!sql.startsWith('INSERT INTO moderation_case_outbox')) return statement;
      return { run(...args) { statement.run(...args); inserted.push(args[0]); throw new Error('Lost local acknowledgement'); } };
    },
  };
  f.store.append = async value => { appended.push(value._id); f.records.set(value._id, value); };
  assert.equal(await recordAction(f.store, f.guild, f.context, record()), '');
  assert.equal(pending(f.db).length, 1);
  await outbox.flush(f.context);
  assert.equal(f.records.size, 1); assert.deepEqual(appended, [inserted[0], inserted[0]]);
  assert.equal(pending(f.db).length, 0);
});

test('known invalid case subjects never enter either storage destination', async t => {
  const f = fixture(t); let appends = 0; f.store.append = async () => { appends++; };
  const warning = await recordAction(f.store, f.guild, f.context, record({ userID: '', channelID: CHANNEL }));
  assert.match(warning, /invalid details and could not be saved/);
  assert.equal(appends, 0); assert.equal(pending(f.db).length, 0);
});

test('background recovery is bounded per guild, respects backoff and isolates failures', async t => {
  const f = fixture(t);
  for (const guild of [GUILD, OTHER]) for (let i = 0; i < outbox.LIMIT_PER_GUILD + 5; i++) outbox.enqueue(f.db, record({ serverID: guild }));
  outbox.enqueue(f.db, record({ serverID: '100000000000000099' }));
  let appends = 0;
  f.store.append = async value => { appends++; if (value.serverID === GUILD) throw new Error('Unavailable guild'); };
  assert.deepEqual(await outbox.flush(f.context), { delivered: outbox.LIMIT_PER_GUILD, failed: outbox.LIMIT_PER_GUILD });
  assert.equal(appends, outbox.LIMIT_PER_GUILD * 2);
  const failed = pending(f.db).filter(row => row.guild === GUILD && row.attempts);
  assert.equal(failed.length, outbox.LIMIT_PER_GUILD);
  assert.ok(failed.every(row => row.attempts === 1 && row.next_attempt > Date.now()));
  f.context.config.server.id = OTHER;
  assert.deepEqual(await outbox.flush(f.context), { delivered: 5, failed: 0 });
  assert.equal(pending(f.db).filter(row => row.guild === GUILD).length, outbox.LIMIT_PER_GUILD + 5);
  assert.equal(pending(f.db).filter(row => row.guild === '100000000000000099').length, 1);
});

test('clear-history drain waits for active delivery and removes the saved case before returning', async t => {
  const f = fixture(t); const queued = outbox.enqueue(f.db, record());
  let release; const gate = new Promise(resolve => { release = resolve; }); let cleared = false;
  f.store.append = async value => { await gate; f.records.set(value._id, value); };
  const active = outbox.deliver(f.context, queued.id, f.store);
  const clear = exclusive(`member:${GUILD}:${USER}`, async () => {
    await outbox.flushMember(f.context, f.store, GUILD, USER);
    await f.store.clearHistory(GUILD, USER); cleared = true;
  });
  await nextTurn(); assert.equal(cleared, false);
  release(); await Promise.all([active, clear]);
  assert.equal(cleared, true); assert.equal(f.records.size, 0); assert.equal(pending(f.db).length, 0);
});

test('background delivery rechecks rows after the member lock so clearing cannot resurrect a case', async t => {
  const f = fixture(t); outbox.enqueue(f.db, record()); let sweep; let appends = 0;
  f.store.append = async value => { appends++; f.records.set(value._id, value); };
  await exclusive(`member:${GUILD}:${USER}`, async () => {
    sweep = outbox.flush(f.context); await nextTurn();
    assert.equal(appends, 0, 'background delivery must wait outside the held member lock');
    await outbox.flushMember(f.context, f.store, GUILD, USER);
    await f.store.clearHistory(GUILD, USER);
  });
  await sweep;
  assert.equal(appends, 1); assert.equal(f.records.size, 0); assert.equal(pending(f.db).length, 0);
});

test('clear-history drains all member retries and leaves other members, guilds and channel subjects alone', async t => {
  const f = fixture(t);
  for (let i = 0; i < outbox.LIMIT_PER_GUILD + 5; i++) outbox.enqueue(f.db, record());
  outbox.enqueue(f.db, record({ userID: undefined, channelID: USER }));
  outbox.enqueue(f.db, record({ userID: OTHER }));
  outbox.enqueue(f.db, record({ serverID: OTHER }));
  f.db.prepare('UPDATE moderation_case_outbox SET next_attempt=?').run(later());
  await exclusive(`member:${GUILD}:${USER}`, () => outbox.flushMember(f.context, f.store, GUILD, USER));
  assert.equal(f.records.size, outbox.LIMIT_PER_GUILD + 5);
  assert.equal(pending(f.db).length, 3);
  assert.equal(pending(f.db).filter(row => row.subject_kind === 'channel').length, 1);
  for (const value of [{ userID: '', channelID: CHANNEL }, { userID: undefined, channelID: '' }, { userID: undefined }]) {
    assert.throws(() => outbox.enqueue(f.db, record(value)), /valid member|valid channel/);
  }
});

test('clear-history aborts when a pending case cannot be delivered instead of leaving it to resurface', async t => {
  const f = fixture(t); outbox.enqueue(f.db, record()); let cleared = false;
  f.store.append = async () => { throw new Error('Unavailable'); };
  await assert.rejects(exclusive(`member:${GUILD}:${USER}`, async () => {
    await outbox.flushMember(f.context, f.store, GUILD, USER); cleared = true;
  }), /Unavailable/);
  assert.equal(cleared, false); assert.equal(pending(f.db).length, 1);
});

test('real Mongo retries a committed case with the same ObjectId after acknowledgement loss', {
  skip: !process.env.MODERATION_TEST_MONGO_URI,
}, async t => {
  const mongoose = require('mongoose');
  const database = `zetacord_outbox_${randomBytes(10).toString('hex')}`;
  const connection = mongoose.createConnection(process.env.MODERATION_TEST_MONGO_URI,
    { dbName: database, serverSelectionTimeoutMS: 5000, bufferCommands: false });
  await connection.asPromise();
  t.after(async () => { await connection.dropDatabase(); await connection.close(); });
  const f = fixture(t); const store = createStore(connection, mongoose); f.context.moderationStore = store;
  const append = store.append; let loseReply = true;
  store.append = async value => {
    const saved = await append(value);
    if (loseReply) { loseReply = false; throw new Error('Lost acknowledgement'); }
    return saved;
  };
  assert.match(await recordAction(store, f.guild, f.context, record()), /saved locally/);
  const id = pending(f.db)[0].id;
  assert.equal(await connection.collection('logs').countDocuments({ serverID: GUILD, userID: USER }), 1);
  assert.deepEqual(await outbox.flush(f.context, { now: later() }), { delivered: 1, failed: 0 });
  const history = await store.history(GUILD, USER, 1, 5);
  assert.equal(history.count, 1); assert.equal(String(history.records[0]._id), id);
  assert.equal(pending(f.db).length, 0);
  const channelCase = outbox.enqueue(f.db, record({ userID: undefined, channelID: USER, channelName: 'general', type: 'Purge' }));
  await outbox.deliver(f.context, channelCase.id, store);
  const savedChannel = await connection.collection('logs').findOne({ _id: new mongoose.Types.ObjectId(channelCase.id) });
  assert.equal(savedChannel.channelID, USER); assert.equal(savedChannel.channelName, 'general');
  assert.equal(savedChannel.userID, undefined);
  assert.equal((await store.history(GUILD, USER, 1, 5)).count, 1);
});

'use strict';
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, statSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { EventEmitter } = require('node:events');
const { setImmediate: drain } = require('node:timers/promises');
const { createHash } = require('node:crypto');
const root = resolve((require.main === module && process.env.ZETA_BENCH_ROOT) || join(__dirname, '..'));
const load = name => require(join(root, 'src', name));
const guildId = '1100000000000000001', channelId = '1100000000000000002';
const user = i => String(1200000000000000000n + BigInt(i));
const epoch = 1760000000000;
const config = structuredClone(require(join(root, 'storage/config.example.json')));
config.server.id = guildId;
const result = { node: process.version };
function measure(name, count) {
  global.gc?.();
  const cpu = process.cpuUsage(), start = performance.now();
  return (extra = {}) => {
    const ms = performance.now() - start;
    const { user, system } = process.cpuUsage(cpu);
    result[name] = { count, ms: +ms.toFixed(3), cpuMs: (user + system) / 1000,
      rssMiB: +(process.memoryUsage.rss() / 1048576).toFixed(1), ...extra };
  };
}

function trace() {
  const file = process.env.ZETA_TRACE;
  if (!file) return Array.from({ length: 4096 }, (_, n) => [n * 8000, n % 220, 10 + n % 80]);
  const rows = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(rows.length, 4096);
  for (const row of rows) {
    assert.equal(row.length, 3);
    assert(row.every(n => Number.isSafeInteger(n) && n >= 0));
    assert(row[2] <= 2000);
  }
  return rows;
}

function configure(db, rows) {
  const automation = load('automation/store').store(db), workflows = load('workflows/store').store(db);
  const xp = load('engagement/store');
  db.exec('BEGIN');
  xp.configureXP(db, guildId, true);
  for (const id of new Set(rows.map(row => row[1]))) xp.optIn(db, guildId, user(id), true);
  for (let n = 0; n < 20; n++) {
    automation.put(guildId, 'responder', 'answer' + n, user(0), {
      trigger: 'faq-' + n, match: 'contains', template: 'Read the guide.', roles: [], cooldown: 5000,
    });
    automation.put(guildId, 'autodelete', 'filter' + n, user(0), {
      channel: channelId, filter: 'contains', text: 'unwanted-' + n, exemptRoles: [],
    });
  }
  for (let n = 0; n < 10; n++) workflows.put(guildId, 'rule', 'issue' + n, user(0), {
    event: 'message', conditions: { roles: [user(10)], contains: 'ticket-' + n }, cooldownSeconds: 30,
    actions: [{ type: 'send', text: 'Request received.', channel: channelId }],
  });
  const add = db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)');
  for (let n = 0; n < 1000; n++) add.run(guildId, user(n), 'project-' + n);
  db.exec('COMMIT');
}

async function chat(path, configured, rows) {
  const { attach } = load('events');
  const catalog = load('catalog'), db = load('state').openState(catalog.features, path);
  const name = configured ? 'configured' : 'plain';
  if (configured) configure(db, rows);
  const client = new EventEmitter();
  client.user = { id: user(99999) };
  let lookups = 0, finished = 0, replies = 0, prepares = 0;
  const channel = { id: channelId, guildId, type: 0, permissionsFor: () => ({ has: () => true }),
    async send() { replies++; } };
  const guild = { id: guildId, roles: { everyone: {} }, channels: { fetch: async () => channel },
    members: { async fetch() { lookups++; return { roles: { cache: new Map() } }; } } };
  const stop = attach(client, { ...catalog, client, config, db,
    features: [...catalog.features, { message() { finished++; } }] });
  const prepare = db.prepare.bind(db);
  db.prepare = sql => { prepares++; return prepare(sql); };
  const realNow = Date.now;
  let at = epoch;
  Date.now = () => at;
  const expected = new Map(), samples = [];
  const messages = rows.map(([delta, id, length], n) => {
    const author = { id: user(id), bot: false };
    const timestamp = epoch + delta;
    if (length && timestamp - (expected.get(id)?.last ?? 0) >= 60000)
      expected.set(id, { last: timestamp, xp: (expected.get(id)?.xp ?? 0) + 15 });
    return { guildId, guild, channel, channelId, author, member: { user: author },
      content: 'hello world '.repeat(Math.ceil(length / 12)).slice(0, length),
      id: String((BigInt(timestamp - 1420070400000) << 22n) + BigInt(n)), createdTimestamp: timestamp };
  });
  db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
  try {
    const done = measure(name, rows.length);
    for (const m of messages) {
      at = m.createdTimestamp;
      const begin = performance.now();
      client.emit('messageCreate', m);
      await drain();
      samples.push(performance.now() - begin);
    }
    done({ lookups, prepares });
    samples.sort((a,b) => a-b);
    result[name].p95us = Math.round(samples[Math.floor(samples.length * 0.95)] * 1000);
    await stop();
    assert.equal(finished, rows.length);
    assert.equal(replies, 0);
    assert.equal(prepare("SELECT value FROM sm_totals WHERE metric='messages'").get().value, rows.length);
    const earned = prepare('SELECT user_id,xp FROM engagement_members WHERE xp>0').all();
    assert.equal(earned.length, configured ? expected.size : 0);
    const byId = new Map([...expected].map(([id, row]) => [user(id), row.xp]));
    for (const row of earned) assert.equal(row.xp, byId.get(row.user_id));
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    result[name].databaseBytes = statSync(path).size;
    result[name].xp = earned.reduce((sum,row) => sum + row.xp, 0);
    return result[name];
  } finally { Date.now = realNow; db.close(); }
}

function voice(db) {
  const xp = load('engagement/store'), voice = load('engagement/voice');
  const guild = { id: guildId, voiceStates: { cache: new Map() } };
  const context = { db, config }, client = { guilds: { cache: new Map([[guildId, guild]]) } };
  xp.configureVoiceXP(db, guildId, true);
  for (let n = 0; n < 32; n++) xp.configureXPRule(db, guildId, 'role', user(n), { factor: 1.5 });
  for (let n = 0; n < 128; n++) {
    xp.optIn(db, guildId, user(n), true);
    const member = { user: { id: user(n) }, roles: { cache: new Map([[user(n % 32), {}]]) } };
    guild.voiceStates.cache.set(user(n), { member, channelId });
  }
  voice.ready(client, context, epoch);
  const done = measure('voice', 100);
  let awarded = 0;
  for (let n = 1; n <= 100; n++) awarded += voice.tick(client, context, epoch + n * 30000).length;
  done({ awarded });
  assert.equal(awarded, 6400);
  assert.equal(xp.member(db, guildId, user(0)).xp, 1100);
  voice.suspend(context);
}

async function history(db) {
  const party = load('games/party'), engagement = load('engagement');
  const context = { db, config };
  const insert = db.prepare("INSERT INTO party_games VALUES(?,?,?,NULL,'spyfall',?,'finished','{}',?)");
  const add = db.prepare(`INSERT INTO engagement_giveaways
    (guild_id,giveaway_id,channel_id,message_id,prize,ends_at,winner_count,status,displayed_version)
    VALUES(?,?,?,?,?,?,1,'ended',1)`);
  db.exec('BEGIN');
  for (let n = 0; n < 20000; n++) {
    insert.run(user(n), guildId, channelId, user(1), epoch - n);
    add.run(guildId, user(n), channelId, user(n), 'Book', epoch - n);
  }
  db.exec('COMMIT');
  const writes = () => db.prepare('SELECT total_changes() AS n').get().n;
  const before = writes();
  const done = measure('idleHistory', 100);
  for (let n = 0; n < 100; n++) {
    await party.tick({}, context, epoch);
    await engagement.tick({}, context, epoch);
  }
  done();
  assert.equal(writes(), before);
}

function ranks() {
  const xp = load('engagement/store');
  const db = load('state').openState([xp], ':memory:');
  try {
    const insert = db.prepare(`INSERT INTO engagement_members(guild_id,user_id,opted_in,xp,points,coins)
      VALUES(?,?,?,?,?,?)`);
    db.exec('BEGIN');
    for (let i = 0; i < 50000; i++)
      insert.run(guildId, user(i), Number(i % 2 === 0), Math.floor(i / 10), i % 50 ? 0 : i, i % 5 ? 0 : i);
    db.exec('COMMIT');
    const size = db.prepare('PRAGMA page_count').get().page_count * db.prepare('PRAGMA page_size').get().page_size;
    const done = measure('ranks', 300);
    for (let i = 0; i < 300; i++) {
      const id = i * 211 % 25000 * 2;
      const rank = xp.rank(db, guildId, user(id));
      assert.equal(rank.position, (4999 - Math.floor(id / 10)) * 5 + (id % 10) / 2 + 1);
    }
    done({ databaseBytes: size });
    for (const field of ['xp', 'points', 'coins']) assert.equal(xp.leaders(db, guildId, field).length, 10);
  } finally { db.close(); }
}

function commands() {
  const { help } = load('help'), { commands } = load('catalog');
  const guild = { id: guildId, name: 'Community' };
  const queries = ['', 'music play', 'game start', 'ticket open', 'xp', 'ban', 'moderation', 'givaway'];
  const hash = createHash('sha256');
  const done = measure('help', 1600);
  for (let n = 0; n < 1600; n++)
    hash.update(JSON.stringify(help(guild, { config, commands }, queries[n % queries.length])));
  done({ digest: hash.digest('hex') });
  const { renderBoard } = load('games/wordle');
  for (const [name, guesses] of [['openingBoard', []], ['playedBoard', ['crane', 'plant']]]) {
    const title = 'Daily Wordle · 2026-12-12';
    const first = renderBoard(guesses, 'apple', title);
    const end = measure(name, 100);
    let bytes = 0;
    for (let n = 0; n < 100; n++) bytes += renderBoard(guesses, 'apple', title).length;
    end({ bytes });
    assert.equal(bytes, first.length * 100);
  }
}

async function main() {
  const dir = mkdtempSync(join(tmpdir(), 'zeta-bench-'));
  try {
    const startup = measure('startup', 1);
    const client = require(join(root, 'index')).buildClient(config, ':memory:');
    startup();
    await client.destroy();
    const rows = trace();
    result.trace = process.env.ZETA_TRACE ? 'event shapes' : 'generated';
    await chat(join(dir, 'plain.db'), false, rows);
    await chat(join(dir, 'configured.db'), true, rows);
    const db = load('state').openState(load('catalog').features, ':memory:');
    try { voice(db); await history(db); } finally { db.close(); }
    ranks();
    commands();
    console.log(JSON.stringify(result, null, 2));
  } finally { rmSync(dir, { recursive: true, force: true }); }
}
if (require.main === module) main().catch(error => { console.error(error); process.exitCode = 1; });
module.exports = { chat };

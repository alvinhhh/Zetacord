'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { openState } = require('../src/state');
const { ChannelType, PermissionsBitField, PermissionFlagsBits: P } = require('discord.js');
const C = require('../src/server-management/common');
const activity = require('../src/server-management/activity');
const guild = '100000000000000001', otherGuild = '100000000000000002';
const at = Date.UTC(2026, 11, 10);
function setup(t, legacy = false) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  if (legacy) db.exec('CREATE TABLE sm_activity_seen (guild TEXT NOT NULL,event TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(guild,event))');
  else C.init(db);
  return { db, config: { server: { id: guild } } };
}

test('message keys keep exact 64-bit identity, arbitrary events and guild isolation', t => {
  const ctx = setup(t);
  const events = ['message:1400000000000000000', 'message:1400000000000000001', 'message:9223372036854775807',
    'message:9223372036854775808', 'message:01400000000000000000', 'message:1400000000000000000suffix',
    'message:1', 'join:1400000000000000000:1000', 'leave:1400000000000000000:1000'];
  for (const event of events) {
    assert.equal(activity.record(ctx, guild, 'messages', 1, at, event), true);
    assert.equal(activity.record(ctx, guild, 'messages', 1, at + 1, event), false);
  }
  assert.equal(activity.record(ctx, otherGuild, 'messages', 1, at, events[0]), true);
  assert.equal(ctx.db.prepare("SELECT count(*) n FROM sm_activity_seen WHERE typeof(event)='integer'").get().n, 4);
  assert.equal(ctx.db.prepare('SELECT value FROM sm_totals WHERE guild=?').get(guild).value, events.length);
});

test('migration is idempotent and preserves retention timestamps and exact legacy keys', t => {
  const ctx = setup(t, true);
  const insert = ctx.db.prepare('INSERT INTO sm_activity_seen VALUES(?,?,?)');
  const events = ['message:1400000000000000000', 'message:9223372036854775808', 'message:01400000000000000000', 'join:member:1000'];
  for (let index = 0; index < events.length; index++) insert.run(guild, events[index], at + index);
  C.init(ctx.db); C.init(ctx.db);
  for (const event of events) assert.equal(activity.record(ctx, guild, 'messages', 1, at + 100, event), false);
  assert.deepEqual(ctx.db.prepare('SELECT created FROM sm_activity_seen ORDER BY created').all().map(row => row.created), events.map((_, index) => at + index));
  assert.equal(ctx.db.prepare('SELECT count(*) n FROM sm_totals').get().n, 0);
  const plan = ctx.db.prepare('EXPLAIN QUERY PLAN DELETE FROM sm_activity_seen WHERE guild=? AND created<?').all(guild, at);
  assert.match(plan.map(row => row.detail).join(' '), /sm_activity_seen_created.*created</);
});

test('legacy writes after downgrade and compact writes after upgrade reject each other exactly', t => {
  const ctx = setup(t);
  const first = 'message:1400000000000000000', second = 'message:1400000000000000001';
  assert.equal(activity.record(ctx, guild, 'messages', 1, at, first), true);
  // This is the unchanged insertion used by the older release, including its changes check.
  const legacy = ctx.db.prepare('INSERT OR IGNORE INTO sm_activity_seen VALUES(?,?,?)');
  assert.equal(legacy.run(guild, first, at + 1).changes, 0);
  assert.equal(legacy.run(guild, second, at + 1).changes, 1);
  assert.equal(legacy.run(guild, second, at + 2).changes, 0);
  C.init(ctx.db);
  assert.equal(activity.record(ctx, guild, 'messages', 1, at + 3, second), false);
  assert.equal(activity.record(ctx, otherGuild, 'messages', 1, at + 3, first), true);
});

test('expiry preserves the exact three-day cutoff and other guilds', async t => {
  const ctx = setup(t), cutoff = at - 3 * 86400000;
  activity.record(ctx, guild, 'messages', 1, cutoff - 1, 'message:1400000000000000000');
  activity.record(ctx, guild, 'messages', 1, cutoff, 'message:1400000000000000001');
  activity.record(ctx, otherGuild, 'messages', 1, cutoff - 1, 'message:1400000000000000000');
  await activity.tick({ guilds: { fetch: async () => ({ id: guild }) } }, ctx, at);
  assert.equal(activity.record(ctx, guild, 'messages', 1, at, 'message:1400000000000000000'), true);
  assert.equal(activity.record(ctx, guild, 'messages', 1, at, 'message:1400000000000000001'), false);
  assert.equal(activity.record(ctx, otherGuild, 'messages', 1, at, 'message:1400000000000000000'), false);
});

test('counter failures roll back deduplication, allowing an exact retry', t => {
  const ctx = setup(t);
  ctx.db.exec("CREATE TRIGGER reject_activity BEFORE INSERT ON sm_totals BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  assert.throws(() => activity.record(ctx, guild, 'messages', 1, at, 'message:1400000000000000000'), /fixture failure/);
  assert.equal(ctx.db.prepare('SELECT count(*) n FROM sm_activity_seen').get().n, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) n FROM sm_series').get().n, 0);
  ctx.db.exec('DROP TRIGGER reject_activity');
  assert.equal(activity.record(ctx, guild, 'messages', 1, at, 'message:1400000000000000000'), true);
});

test('voice midnight splits and session cursor roll back together on failure', async t => {
  const ctx = setup(t), start = Date.UTC(2026, 11, 9, 23, 59), member = '100000000000000003';
  const channel = { id: 'voice', guildId: guild, type: ChannelType.GuildVoice,
    permissionsFor: () => new PermissionsBitField([P.ViewChannel, P.Connect]), permissionOverwrites: { cache: new Map() } };
  const server = { id: guild, roles: { everyone: { id: guild } }, channels: { fetch: async () => channel }, voiceStates: { cache: new Map() } };
  server.voiceStates.cache.set(member, { id: member, guild: server, channelId: channel.id, member: { user: { bot: false } } });
  const client = { guilds: { fetch: async () => server } };
  await activity.ready(server, ctx, start);
  ctx.db.exec("CREATE TRIGGER reject_voice BEFORE INSERT ON sm_series WHEN NEW.day='2026-12-10' BEGIN SELECT RAISE(ABORT,'fixture failure'); END");
  await assert.rejects(activity.tick(client, ctx, start + 120000), /fixture failure/);
  assert.equal(ctx.db.prepare('SELECT count(*) n FROM sm_series').get().n, 0);
  assert.equal(ctx.db.prepare('SELECT count(*) n FROM sm_totals').get().n, 0);
  assert.equal(ctx.db.prepare('SELECT started FROM sm_voice_sessions').get().started, start);
  ctx.db.exec('DROP TRIGGER reject_voice');
  await activity.tick(client, ctx, start + 120000);
  assert.deepEqual(activity.series(ctx, guild, 'voice_minutes', 2, start + 120000).map(row => row.value), [1, 1]);
  await activity.tick(client, ctx, start + 120000);
  assert.equal(ctx.db.prepare('SELECT value FROM sm_totals').get().value, 2);
});


test('migration failure leaves the legacy schema and replay protection intact', t => {
  const ctx = setup(t, true);
  ctx.db.prepare('INSERT INTO sm_activity_seen VALUES(?,?,?)').run(guild, 'message:1400000000000000000', at);
  ctx.db.exec('CREATE TABLE sm_activity_seen_compact (reserved TEXT)');
  assert.throws(() => C.init(ctx.db), /already exists/);
  assert.equal(ctx.db.prepare('PRAGMA table_info(sm_activity_seen)').all().find(row => row.name === 'event').type, 'TEXT');
  assert.equal(ctx.db.prepare('SELECT event,created FROM sm_activity_seen').get().event, 'message:1400000000000000000');
  ctx.db.exec('DROP TABLE sm_activity_seen_compact');
  C.init(ctx.db);
  assert.equal(activity.record(ctx, guild, 'messages', 1, at + 1, 'message:1400000000000000000'), false);
});

test('counters and compact replay keys remain durable after closing and reopening WAL storage', t => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'zeta-activity-test-'));
  const filename = path.join(folder, 'state.sqlite');
  let db;
  t.after(() => { db?.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  db = openState([C], filename);
  let ctx = { db, config: { server: { id: guild } } };
  assert.equal(activity.record(ctx, guild, 'messages', 1, at, 'message:1400000000000000000'), true);
  db.close(); db = openState([C], filename);
  ctx = { ...ctx, db };
  assert.equal(activity.record(ctx, guild, 'messages', 1, at + 1, 'message:1400000000000000000'), false);
  assert.equal(db.prepare('SELECT value FROM sm_totals WHERE guild=?').get(guild).value, 1);
  assert.deepEqual(activity.series(ctx, guild, 'messages', 1, at).map(row => row.value), [1]);
});

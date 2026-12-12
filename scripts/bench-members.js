// Local hook benchmark; all Discord calls use deterministic in-process fixtures.
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');
const { performance } = require('node:perf_hooks');

const root = process.env.ZETA_BENCH_ROOT || path.resolve(__dirname, '..');
assert.ok(path.isAbsolute(root), 'ZETA_BENCH_ROOT must be an absolute path');
const { message } = require(path.join(root, 'src/member-tools/hooks'));
const { init, runtime } = require(path.join(root, 'src/member-tools/store'));

async function measure(users, mode) {
  const db = new DatabaseSync(':memory:');
  init(db);
  const keywordsPerUser = 5, awayUsers = Math.min(users, 5000);
  const insert = db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)');
  const away = db.prepare('INSERT INTO mt_afk VALUES(?,?,?,?)');
  db.exec('BEGIN');
  for (let n = 0; n < users; n++) {
    const id = `user-${String(n).padStart(6, '0')}`;
    insert.run('guild', id, 'shared topic');
    for (let k = 1; k < keywordsPerUser; k++) insert.run('guild', id, `project-${n}-${k}`);
  }
  for (let n = 0; n < awayUsers; n++) away.run('guild', `away-${n}`, 'At lunch', 1000);
  db.exec('CREATE TABLE unrelated(n INTEGER); INSERT INTO unrelated VALUES(0); COMMIT');
  const unrelated = db.prepare('UPDATE unrelated SET n=n+1');
  let dms = 0, replies = 0, channelFetches = 0, memberFetches = 0;
  const channel = { permissionsFor: () => ({ has: () => true }), isThread: () => false };
  const guild = {
    id: 'guild',
    channels: { fetch: async () => { channelFetches++; return channel; } },
    members: { fetch: async () => {
      memberFetches++;
      return { user: { bot: false, send: async payload => {
        assert.equal(payload.content, '**Keyword alert** · <https://discord.com/channels/guild/text/source>');
        assert.deepEqual(payload.allowedMentions.parse, []);
        dms++;
      } } };
    } },
  };
  const context = { db, config: { server: { id: 'guild' } } };
  const mentions = mode === 'mentions' || mode === 'afk-only';
  const m = { id: 'source', guildId: 'guild', guild, channelId: 'text', author: { id: 'author', bot: false },
    content: mode === 'afk-only' ? '' : mode === 'matches' ? 'A SHARED TOPIC for everyone.' : mode === 'near-miss'
      ? 'Discussing project timelines and shared interests, without a subscribed term.'
      : 'Conversation without a subscribed keyword. 😀',
    mentions: { users: new Map(mentions ? Array.from({ length: 5 }, (_, n) => [`away-${n}`, {}]) : []) },
    reply: async payload => { assert.equal(payload.content.split('\n').length, 5); replies++; },
  };
  async function run() {
    runtime(db).cooldowns.clear();
    if (mode === 'unrelated-writes') unrelated.run();
    await message(m, context);
  }
  const coldStart = performance.now();
  await run();
  const coldMs = performance.now() - coldStart;
  for (let n = 0; n < 10; n++) await run();
  const batches = 7, iterations = 15, samples = [];
  const before = process.cpuUsage();
  for (let batch = 0; batch < batches; batch++) {
    const start = performance.now();
    for (let n = 0; n < iterations; n++) await run();
    samples.push((performance.now() - start) / iterations);
  }
  const cpu = process.cpuUsage(before);
  samples.sort((a, b) => a - b);
  const calls = 1 + 10 + batches * iterations;
  const expectedDms = mode === 'matches' ? Math.min(users, 20) * calls : 0;
  assert.equal(dms, expectedDms);
  assert.equal(channelFetches, expectedDms);
  assert.equal(memberFetches, expectedDms);
  assert.equal(replies, mentions ? calls : 0);
  db.close();
  return { users, highlights: users * keywordsPerUser, awayUsers, mode,
    coldMs: +coldMs.toFixed(3), medianMs: +samples[3].toFixed(3),
    cpuMsPerMessage: +((cpu.user + cpu.system) / 1000 / (batches * iterations)).toFixed(3),
    assertions: { calls, dms, replies, channelFetches, memberFetches } };
}

(async () => {
  const results = [];
  for (const [users, mode] of [[0, 'no-match'], [1000, 'no-match'], [10000, 'no-match'],
    [10000, 'near-miss'], [10000, 'afk-only'], [10000, 'mentions'], [10000, 'matches'], [10000, 'unrelated-writes']]) {
    results.push(await measure(users, mode));
  }
  console.log(JSON.stringify({ root, node: process.version, results }, null, 2));
})().catch(error => { console.error(error); process.exitCode = 1; });

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openState } = require('../src/state');
const { statement, revision, snapshot } = require('../src/sql');
const { commands, features } = require('../src/catalog');
const xp = require('../src/engagement/store');
const voice = require('../src/engagement/voice');
const { help } = require('../src/help');

test('startup leaves the rendering, audio and Mongo clients unloaded until used', () => {
  for (const name of ['@napi-rs/canvas', 'lavalink-client', 'mongoose']) {
    assert.equal(require.cache[require.resolve(name)], undefined, name);
  }
});

test('message dispatch keeps SQL preparation bounded and skips irrelevant workflow lookups', async t => {
  const { chat } = require('../scripts/bench');
  const dir = mkdtempSync(join(tmpdir(), 'zeta-dispatch-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  // Check work counts instead of elapsed time on busy test hosts. Repeat
  // authors inside and outside the XP cooldown and reach every message hook.
  const rows = Array.from({ length: 128 }, (_, i) => [i * 1000, i % 8, 30]);
  for (const configured of [false, true]) {
    const run = await chat(join(dir, configured ? 'configured.db' : 'plain.db'), configured, rows);
    assert.equal(run.lookups, 0);
    assert.ok(run.prepares <= 24, `prepared ${run.prepares} statements for ${run.count} messages`);
    assert.equal(run.xp, configured ? 8 * 2 * 15 : 0);
  }
});

test('statements are per database, bounded and do not cache query results', t => {
  const first = new DatabaseSync(':memory:'), second = new DatabaseSync(':memory:');
  t.after(() => { first.close(); second.close(); });
  const query = 'SELECT ? AS n';
  const saved = statement(first, query);
  assert.equal(statement(first, query), saved);
  assert.notEqual(statement(second, query), saved);
  assert.equal(saved.get(5).n, 5);
  assert.equal(saved.get(8).n, 8);
  for (let i = 0; i < 64; i++) statement(first, 'SELECT ' + i);
  assert.notEqual(statement(first, query), saved);
  assert.throws(() => revision(first, 'invalid name'), /Invalid table/);
});

test('rollback of the first lazy snapshot never publishes temporary results', t => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec("CREATE TABLE preferences (id TEXT); INSERT INTO preferences VALUES ('initial')");
  let reads = 0;
  const read = snapshot('preferences', db => {
    reads++;
    return db.prepare('SELECT id FROM preferences').get().id;
  });
  db.exec("BEGIN; UPDATE preferences SET id='temporary'");
  assert.equal(read(db, 'g'), 'temporary');
  db.exec('ROLLBACK');
  assert.equal(read(db, 'g'), 'initial');
  db.exec('CREATE TABLE unrelated (id TEXT); INSERT INTO unrelated VALUES (1)');
  assert.equal(read(db, 'g'), 'initial');
  assert.equal(reads, 2);
  db.exec("UPDATE preferences SET id='replacement'");
  assert.equal(read(db, 'g'), 'replacement');
  assert.equal(reads, 3);
});

test('new files use smaller pages and legacy files retain page size, durability and balances', t => {
  const dir = mkdtempSync(join(tmpdir(), 'zeta-db-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const size of [1024, 4096]) {
    const file = join(dir, size + '.db');
    if (size === 4096) {
      const legacy = new DatabaseSync(file);
      legacy.exec('PRAGMA page_size=4096');
      xp.init(legacy);
      legacy.exec(`CREATE INDEX engagement_coins_rank ON engagement_members(guild_id,coins DESC,user_id);
        INSERT INTO engagement_members(guild_id,user_id,coins) VALUES ('g','member',123)`);
      legacy.close();
    }
    for (let n = 0; n < 2; n++) {
      const db = openState(features, file);
      try {
        assert.equal(db.prepare('PRAGMA page_size').get().page_size, size);
        assert.equal(db.prepare('PRAGMA journal_mode').get().journal_mode, 'wal');
        assert.ok(db.prepare('PRAGMA synchronous').get().synchronous >= 2);
        if (size === 4096) assert.equal(xp.member(db, 'g', 'member').coins, 123);
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok');
      } finally { db.close(); }
    }
  }
});

test('sparse score indexes preserve top scores, opt-outs, ties and zero-value ranks', t => {
  const db = openState([xp], ':memory:');
  t.after(() => db.close());
  const insert = db.prepare('INSERT INTO engagement_members(guild_id,user_id,opted_in,xp,coins,points) VALUES(?,?,?,?,?,?)');
  for (let n = 0; n < 85; n++) insert.run('g', String(n), Number(n % 4 !== 0), n % 6, n % 2, n % 5);
  insert.run('other', '1', 1, 5000, 5000, 5000);
  const records = db.prepare("SELECT * FROM engagement_members WHERE guild_id='g'").all();
  for (const key of ['xp', 'coins', 'points']) {
    const sorted = records.filter(row => key !== 'xp' || row.opted_in)
      .sort((a,b) => b[key] - a[key] || (a.user_id < b.user_id ? -1 : 1));
    const top = sorted.filter(row => row[key] > 0).slice(0,10);
    assert.deepEqual(xp.leaders(db, 'g', key).map(row => row.user_id), top.map(row => row.user_id));
    if (key === 'xp') for (const row of records)
      assert.equal(xp.rank(db, 'g', row.user_id).position, row.opted_in ? sorted.indexOf(row) + 1 : null);
  }
});

test('voice policies are read once per tick and fresh XP eligibility still applies', t => {
  const db = openState([xp], ':memory:');
  t.after(() => db.close());
  const guild = { id: 'g', voiceStates: { cache: new Map() } };
  const client = { guilds: { cache: new Map([['g', guild]]) } };
  xp.configureVoiceXP(db, 'g', true);
  xp.configureXPRule(db, 'g', 'role', 'a', { factor: 0.5 });
  for (let n = 0; n < 32; n++) {
    const id = String(n);
    xp.optIn(db, 'g', id, true);
    guild.voiceStates.cache.set(id, { channelId: 'music', member: { user: { id }, roles: { cache: new Map([['a', {}]]) } } });
  }
  voice.ready(client, { db }, 0);
  const spy = t.mock.method(xp, 'xpRules');
  assert.equal(voice.tick(client, { db }, 60000).length, 32);
  assert.equal(spy.mock.callCount(), 1);
  assert.equal(xp.member(db, 'g', '0').xp, 7);
  xp.optIn(db, 'g', '0', false);
  assert.equal(voice.tick(client, { db }, 120000).length, 31);
  assert.equal(xp.member(db, 'g', '0').xp, 7);
});

test('warm help pages are independent and reflect guild, icon, prefix and color changes', () => {
  const context = { commands, config: { client: { prefix: '!', color: '#222222' } } };
  const guild = { id: 'g', name: 'First', iconURL: () => 'https://example.org/first.png' };
  const first = help(guild, context, 'help');
  const expected = JSON.stringify(first);
  first.embeds[0].setTitle('Modified');
  const second = help(guild, context, 'help');
  assert.equal(JSON.stringify(second), expected);
  second.components[0].components[0].setPlaceholder('Changed');
  assert.equal(JSON.stringify(help(guild, context, 'help')), expected);
  context.config.client = { color: '#112233', prefix: 'new!' };
  guild.iconURL = () => 'https://example.org/new.png';
  const updated = help(guild, context, 'help').embeds[0].toJSON();
  assert.equal(updated.color, 0x112233);
  assert.equal(updated.thumbnail.url, guild.iconURL());
  assert.match(updated.title, /new!help/);
  assert.match(help(guild, context).embeds[0].toJSON().title, /First/);
  guild.name = 'Second';
  assert.match(help(guild, context).embeds[0].toJSON().title, /Second/);
});

test('opening boards have independent buffers and no previous player pixels survive reuse', () => {
  const { renderBoard } = require('../src/games/wordle');
  const blank = renderBoard([], 'apple', 'Practice');
  const reference = Buffer.from(blank);
  blank.fill(0);
  const play = renderBoard(['crane'], 'apple', 'Practice');
  assert.notDeepEqual(play, reference);
  assert.deepEqual(renderBoard([], 'lemon', 'Practice'), reference);
  assert.notDeepEqual(renderBoard([], 'apple', 'Different'), reference);
  assert.deepEqual(renderBoard(['crane'], 'apple', 'Practice'), play);
  const { surface, png } = require('../src/drawing');
  const canvas = surface(80, 80);
  const ctx = canvas.getContext('2d');
  ctx.fillRect(0, 0, 80, 80);
  ctx.translate(10, 5);
  png(canvas);
  const next = surface(80, 80);
  assert.equal(next, canvas);
  const fresh = next.getContext('2d');
  assert.equal(fresh.getTransform().e, 0);
  assert.ok(fresh.getImageData(0, 0, 80, 80).data.every(byte => byte === 0));
});

test('scheduled work searches only active games and pending giveaways, reusing its queries', async t => {
  const db = openState(features, ':memory:');
  t.after(() => db.close());
  const context = { db, config: { server: { id: 'guild' } } };
  const plans = [];
  const prepare = db.prepare.bind(db);
  db.prepare = sql => {
    if (/FROM (party_games|engagement_giveaways) WHERE/.test(sql))
      plans.push(prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' '));
    return prepare(sql);
  };
  for (let n = 0; n < 5; n++) {
    await require('../src/games/party').tick({}, context, n);
    await require('../src/engagement').tick({}, context, n);
  }
  assert.equal(plans.length, 3);
  assert.match(plans[0], /party_live_matches/);
  assert.match(plans[1], /engagement_open_due/);
  assert.match(plans[2], /engagement_pending_delivery/);
  assert.doesNotMatch(plans.join(' '), /TEMP B-TREE/);
});

test('the bundled fallback renders ranks and suits when system fonts are unavailable', () => {
  require('node:child_process').execFileSync(process.execPath, ['-e', `
    const assert = require('node:assert/strict');
    const { surface, png } = require('./src/drawing');
    function glyph(text) {
      const c = surface(48, 48), ctx = c.getContext('2d');
      ctx.font = '24px sans-serif';
      assert.ok(ctx.measureText(text).width > 0);
      ctx.fillText(text, 0, 28);
      return png(c).toString('base64');
    }
    assert.equal(new Set([...'A5♠♥♦♣'].map(glyph)).size, 6);
  `], { cwd: join(__dirname, '..'), env: { ...process.env, DISABLE_SYSTEM_FONTS_LOAD: '1' } });
});

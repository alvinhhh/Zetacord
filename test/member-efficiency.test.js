const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { message } = require('../src/member-tools/hooks');
const { init, runtime } = require('../src/member-tools/store');

function fixture(t, db = new DatabaseSync(':memory:')) {
  init(db);
  t.after(() => db.close());
  const dms = [], replies = [], fetched = [];
  const channel = { permissionsFor: () => ({ has: () => true }), isThread: () => false };
  const guild = {
    id: 'guild', channels: { fetch: async () => channel },
    members: { fetch: async ({ user }) => {
      fetched.push(user);
      return { id: user, user: { bot: false, send: async payload => dms.push({ id: user, payload }) } };
    } },
  };
  const context = { db, config: { server: { id: guild.id } } };
  const send = async (content, author = 'author', mentions = []) => {
    runtime(db).cooldowns.clear();
    await message({ id: 'message', guildId: guild.id, guild, channelId: 'text', content,
      author: { id: author, bot: false }, mentions: { users: new Map(mentions.map(id => [id, {}])) },
      reply: async payload => replies.push(payload) }, context);
  };
  return { db, dms, replies, fetched, guild, send };
}

test('cached highlights match the original literal matcher, recipient order and limit', async t => {
  const w = fixture(t);
  const add = w.db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)');
  const keywords = ['topic', 'opic', '😀', '\uDE00', 'i\u0307', 'é', 'e\u0301', '', '\u0000', 'ß', 'İ', 'aa'];
  for (let n = 30; n >= 0; n--) {
    const id = `user-${String(n).padStart(2, '0')}`;
    add.run('guild', id, keywords[n % keywords.length]);
    add.run('guild', id, `unused-${n}`);
  }
  add.run('elsewhere', 'outside', 'topic');
  for (const content of ['TOPIC', '😀', 'İ É e\u0301 Straße', '\u0000', '\uD800', 'aaa', 'topic 😀 İ É e\u0301 \u0000 ß']) {
    for (const author of ['author', 'user-00', 'user-16']) {
      const expected = [...new Set(w.db.prepare('SELECT user_id,keyword FROM mt_highlights WHERE guild_id=? AND user_id<>?')
        .all('guild', author).filter(row => content.toLocaleLowerCase('en-US').includes(row.keyword)).map(row => row.user_id))].slice(0, 20);
      w.dms.length = 0;
      await w.send(content, author);
      assert.deepEqual(w.dms.map(row => row.id), expected);
      for (const { payload } of w.dms) {
        assert.equal(payload.content, '**Keyword alert** · <https://discord.com/channels/guild/text/message>');
        assert.deepEqual(payload.allowedMentions, { parse: [], repliedUser: false });
      }
    }
  }
});

test('highlight snapshots observe direct inserts, updates, deletes and transaction rollback', async t => {
  const w = fixture(t);
  const add = w.db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)');
  await w.send('hello');
  add.run('guild', 'first', 'hello');
  await w.send('hello'); assert.deepEqual(w.dms.map(r => r.id), ['first']);
  w.db.prepare("UPDATE mt_highlights SET keyword='changed'").run();
  w.dms.length = 0;
  await w.send('hello'); assert.equal(w.dms.length, 0);
  w.db.exec('BEGIN');
  w.db.prepare("UPDATE mt_highlights SET user_id='temporary'").run();
  await w.send('changed'); assert.equal(w.dms.at(-1).id, 'temporary');
  w.db.exec('ROLLBACK');
  w.db.prepare("UPDATE mt_highlights SET user_id='replacement'").run();
  w.dms.length = 0;
  await w.send('changed'); assert.deepEqual(w.dms.map(r => r.id), ['replacement']);
  w.db.prepare('DELETE FROM mt_highlights').run();
  w.dms.length = 0;
  await w.send('changed'); assert.equal(w.dms.length, 0);
});

test('merging shared and overlapping keyword matches preserves first-match order and distinct recipients', async t => {
  const w = fixture(t);
  const add = w.db.prepare('INSERT OR IGNORE INTO mt_highlights VALUES(?,?,?)');
  const words = ['alpha', 'lpha', 'beta', 'eta', 'gamma', 'am', '😀a', 'a😀', 'i\u0307', 'i', '', 'a', 'aa'];
  let seed = 12345;
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);
  for (let n = 79; n >= 0; n--) {
    for (let k = 0; k < 10; k++) add.run('guild', `user-${String(n).padStart(2, '0')}`, words[random() % words.length]);
  }
  for (let n = 0; n < 40; n++) {
    const content = Array.from({ length: 5 }, () => words[random() % words.length]).join(' ');
    const author = `user-${String(random() % 80).padStart(2, '0')}`;
    const expected = [...new Set(w.db.prepare('SELECT user_id,keyword FROM mt_highlights WHERE guild_id=? AND user_id<>?')
      .all('guild', author).filter(row => content.toLocaleLowerCase('en-US').includes(row.keyword)).map(row => row.user_id))].slice(0, 20);
    w.dms.length = 0;
    await w.send(content, author);
    assert.deepEqual(w.dms.map(row => row.id), expected);
  }
});

test('AFK lookups observe SQL changes, preserve the first-five mention boundary and clear returning authors', async t => {
  const w = fixture(t);
  await w.send('hello');
  const add = w.db.prepare('INSERT INTO mt_afk VALUES(?,?,?,?)');
  for (let n = 0; n < 7; n++) add.run('guild', `user-${n}`, `reason-${n}`, 1000);
  await w.send('', 'user-0', ['user-0', 'user-1', 'user-2', 'user-3', 'user-4', 'user-5']);
  assert.equal(w.replies.length, 1);
  assert.match(w.replies[0].content, /^Your away status was cleared\./);
  assert.equal(w.replies[0].content.split('\n').length, 5);
  assert.doesNotMatch(w.replies[0].content, /user-5/);
  assert.equal(w.db.prepare("SELECT 1 FROM mt_afk WHERE user_id='user-0'").get(), undefined);
  w.db.prepare("UPDATE mt_afk SET reason='new reason' WHERE user_id='user-1'").run();
  await w.send('', 'author', ['user-1']);
  assert.match(w.replies.at(-1).content, /new reason/);
  w.db.prepare('DELETE FROM mt_afk').run();
  const count = w.replies.length;
  await w.send('', 'author', ['user-1']);
  assert.equal(w.replies.length, count);
});

test('snapshots observe commits by another SQLite connection', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'zetacord-member-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'state.sqlite');
  const w = fixture(t, new DatabaseSync(path));
  const external = new DatabaseSync(path);
  t.after(() => external.close());
  await w.send('hello');
  external.prepare('INSERT INTO mt_highlights VALUES(?,?,?)').run('guild', 'outside', 'hello');
  external.prepare('INSERT INTO mt_afk VALUES(?,?,?,?)').run('guild', 'away', 'external reason', 1000);
  await w.send('hello', 'author', ['away']);
  assert.deepEqual(w.dms.map(r => r.id), ['outside']);
  assert.match(w.replies.at(-1).content, /external reason/);
  external.exec('DELETE FROM mt_highlights; DELETE FROM mt_afk;');
  w.dms.length = 0;
  const replies = w.replies.length;
  await w.send('hello', 'author', ['away']);
  assert.equal(w.dms.length, 0);
  assert.equal(w.replies.length, replies);
});

test('cached candidates still recheck consent and permissions for each recipient', async t => {
  const w = fixture(t);
  w.db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)').run('guild', 'user', 'hello');
  await w.send('unmatched');
  w.guild.channels.fetch = async () => {
    w.db.prepare('DELETE FROM mt_highlights').run();
    return { permissionsFor: () => ({ has: () => true }), isThread: () => false };
  };
  await w.send('hello');
  assert.equal(w.dms.length, 0);
  w.db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)').run('guild', 'user', 'hello');
  w.guild.channels.fetch = async () => ({ permissionsFor: () => ({ has: () => false }) });
  await w.send('hello');
  assert.equal(w.dms.length, 0);
});

test('oversized highlight sets stream every keyword and refresh after SQL changes', async t => {
  const w = fixture(t);
  w.db.exec(`WITH RECURSIVE n(value) AS (SELECT 0 UNION ALL SELECT value+1 FROM n WHERE value<50000)
    INSERT INTO mt_highlights SELECT 'guild', printf('user-%05d',value), printf('unused-%05d',value) FROM n`);
  w.db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)').run('guild', 'zz-last', 'last keyword');
  await w.send('last keyword');
  await w.send('last keyword');
  assert.deepEqual(w.dms.map(r => r.id), ['zz-last', 'zz-last']);
  w.db.exec("DELETE FROM mt_highlights WHERE user_id<>'zz-last'");
  w.dms.length = 0;
  await w.send('last keyword');
  assert.deepEqual(w.dms.map(r => r.id), ['zz-last']);
});

test('messages from present authors need no SQLite write transaction after initialization', async t => {
  const w = fixture(t);
  w.db.prepare('INSERT INTO mt_afk VALUES(?,?,?,?)').run('guild', 'away', 'At lunch', 1000);
  w.db.prepare('INSERT INTO mt_highlights VALUES(?,?,?)').run('guild', 'watcher', 'hello');
  await w.send('unmatched');
  w.db.exec('PRAGMA query_only=ON');
  await w.send('hello', 'author', ['away']);
  assert.deepEqual(w.dms.map(r => r.id), ['watcher']);
  assert.match(w.replies[0].content, /At lunch/);
});

test('non-text keywords imported through SQL retain the original includes coercion', async t => {
  const w = fixture(t);
  w.db.exec("INSERT INTO mt_highlights VALUES('guild','user',CAST('hello' AS BLOB))");
  const keyword = w.db.prepare('SELECT keyword FROM mt_highlights').get().keyword;
  await w.send(`A ${String(keyword)} subscription`);
  assert.deepEqual(w.dms.map(r => r.id), ['user']);
});

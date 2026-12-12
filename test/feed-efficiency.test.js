const test = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const feeds = require('../src/feeds');
const { createReader, request } = require('../src/feeds/providers');

const xml = (...ids) => '<rss><channel>' + ids.map(id =>
  `<item><guid>${id}</guid><title>${id}</title><link>https://example.org/${id}</link></item>`).join('') + '</channel></rss>';
const config = () => ({ server: { id: 'guild' }, integrations: { rss: { news: 'https://example.org/feed' } } });
function setup(t, count = 4) {
  const db = new DatabaseSync(':memory:');
  feeds.init(db);
  t.after(() => db.close());
  const sent = [], channels = new Map();
  for (let i = 0; i < count; i++) {
    const id = String(i);
    db.prepare("INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check) VALUES('guild',?,'rss','news','[]',0)").run(id);
    channels.set(id, { isSendable: () => true, send: async p => sent.push([id, p.embeds[0].data.title]) });
  }
  const c = { db, config: config(), client: { guilds: { cache: new Map([['guild', { channels: { cache: channels } }]]) } } };
  return { c, sent, channels, rows: () => db.prepare('SELECT * FROM feed_subscriptions ORDER BY id').all() };
}

test('polling shares one source read, retains the four-row budget and independent progress', async t => {
  const f = setup(t, 5);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => { calls++; return new Response(xml('new', 'old'), { headers: { ETag: 'v1' } }); });
  f.c.db.prepare("UPDATE feed_subscriptions SET seen='[\"old\"]' WHERE channel='0'").run();
  await feeds.tick(f.c.client, f.c, 10);
  assert.equal(calls, 1);
  assert.deepEqual(f.sent.filter(([id]) => id === '0'), [['0', 'new']]);
  assert.deepEqual(f.sent.filter(([id]) => id === '1'), [['1', 'old'], ['1', 'new']]);
  assert.equal(f.rows()[4].next_check, 0);
  assert.ok(f.rows().slice(0, 4).every(row => row.next_check === 180010));
  await feeds.tick(f.c.client, f.c, 20);
  assert.equal(calls, 2);
  assert.equal(f.rows()[4].next_check, 180020);
});

test('a failed delivery resumes independently using a validated unchanged body', async t => {
  const f = setup(t, 2);
  let calls = 0, fail = true;
  f.channels.get('0').send = async p => {
    const title = p.embeds[0].data.title;
    if (title === 'new' && fail) throw new Error('Temporary Discord failure');
    f.sent.push(['0', title]);
  };
  t.mock.method(globalThis, 'fetch', async (url, opts) => {
    calls++;
    if (calls === 1) return new Response(xml('new', 'old'), { headers: { ETag: 'v1' } });
    assert.equal(new Headers(opts.headers).get('if-none-match'), 'v1');
    return new Response(null, { status: 304 });
  });
  await feeds.tick(f.c.client, f.c, 10);
  assert.deepEqual(JSON.parse(f.rows()[0].seen), ['old']);
  assert.equal(f.rows()[0].next_check, 300010);
  assert.equal(f.rows()[1].error, null);
  fail = false;
  await feeds.tick(f.c.client, f.c, 300010);
  assert.equal(calls, 2);
  assert.deepEqual(f.sent.filter(([id]) => id === '0'), [['0', 'old'], ['0', 'new']]);
  assert.deepEqual(f.sent.filter(([id]) => id === '1'), [['1', 'old'], ['1', 'new']]);
  assert.ok(f.rows().every(row => row.error === null));
});

test('removal during a shared read prevents that subscription from posting', async t => {
  const f = setup(t, 2);
  let resume;
  t.mock.method(globalThis, 'fetch', () => new Promise(resolve => { resume = resolve; }));
  const pending = feeds.tick(f.c.client, f.c, 0);
  f.c.db.prepare("DELETE FROM feed_subscriptions WHERE channel='0'").run();
  resume(new Response(xml('new')));
  await pending;
  assert.deepEqual(f.sent, [['1', 'new']]);
});

test('different sources retain separate results within a poll', async t => {
  const f = setup(t, 2);
  f.c.config.integrations.rss.other = 'https://example.org/other';
  f.c.db.prepare("UPDATE feed_subscriptions SET account='other' WHERE channel='1'").run();
  const calls = [];
  t.mock.method(globalThis, 'fetch', async url => { calls.push(url); return new Response(xml(url)); });
  await feeds.tick(f.c.client, f.c, 0);
  assert.equal(calls.length, 2);
  assert.deepEqual(f.sent, [['0', 'https://example.org/feed'], ['1', 'https://example.org/other']]);
});

test('a provider error schedules all subscribers for retry and retries the provider', async t => {
  const f = setup(t, 4);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => ++calls === 1
    ? new Response('Unavailable', { status: 503 }) : new Response(xml('new')));
  await feeds.tick(f.c.client, f.c, 0);
  assert.equal(calls, 1);
  assert.equal(f.sent.length, 0);
  assert.ok(f.rows().every(row => row.next_check === 300000 && row.error));
  await feeds.tick(f.c.client, f.c, 300000);
  assert.equal(calls, 2);
  assert.equal(f.sent.length, 4);
});

test('GET validation preserves the cached representation through errors and replaces it on 200', async () => {
  const read = createReader(), cfg = config();
  let step = 0;
  const mock = async (url, opts) => {
    const headers = new Headers(opts.headers);
    step++;
    if (step === 1) {
      assert.equal(headers.has('if-none-match'), false);
      return new Response(xml('one'), { headers: { ETag: 'v1', 'Last-Modified': 'Fri, 11 Dec 2026 12:00:00 GMT' } });
    }
    assert.equal(headers.get('if-none-match'), step === 5 ? 'v2' : 'v1');
    if (step === 2) return new Response(null, { status: 304 });
    if (step === 3) return new Response('error', { status: 500 });
    if (step === 4) return new Response(xml('two'), { headers: { ETag: 'v2' } });
    return new Response(null, { status: 304 });
  };
  const run = () => read('rss', 'news', cfg, {}, mock);
  assert.equal((await run())[0].id, 'one');
  assert.equal((await run())[0].id, 'one');
  await assert.rejects(run(), /HTTP 500/);
  assert.equal((await run())[0].id, 'two');
  assert.equal((await run())[0].id, 'two');
});

test('Last-Modified works without ETag and config changes do not reuse another URL body', async () => {
  const read = createReader(), cfg = config();
  let calls = 0;
  const mock = async (url, opts) => {
    calls++;
    const conditional = new Headers(opts.headers).get('if-modified-since');
    if (calls === 2) {
      assert.equal(conditional, 'Fri, 11 Dec 2026 12:00:00 GMT');
      return new Response(null, { status: 304 });
    }
    assert.equal(conditional, null);
    return new Response(xml(url), { headers: { 'Last-Modified': 'Fri, 11 Dec 2026 12:00:00 GMT' } });
  };
  await read('rss', 'news', cfg, {}, mock);
  await read('rss', 'news', cfg, {}, mock);
  cfg.integrations.rss.news = 'https://example.org/changed';
  assert.equal((await read('rss', 'news', cfg, {}, mock))[0].id, cfg.integrations.rss.news);
});

test('validators are scoped to credentials and POST provider calls remain unconditional', async () => {
  const read = createReader();
  const reddit = JSON.stringify({ data: { children: [{ data: { name: 'one', title: 'Post', permalink: '/one' } }] } });
  const seen = [];
  const mock = async (url, opts) => {
    const headers = new Headers(opts.headers);
    seen.push([opts.method || 'GET', headers.get('authorization'), headers.get('if-none-match')]);
    if (url.includes('tiktok')) return Response.json({ error: { code: 'ok' }, data: { videos: [] } }, { headers: { ETag: 'v1' } });
    return new Response(reddit, { headers: { ETag: 'v1' } });
  };
  await read('reddit', 'news', {}, { REDDIT_ACCESS_TOKEN: 'one' }, mock);
  await read('reddit', 'news', {}, { REDDIT_ACCESS_TOKEN: 'two' }, mock);
  await read('reddit', 'news', {}, { REDDIT_ACCESS_TOKEN: 'one' }, mock);
  await read('tiktok', 'news', {}, { TIKTOK_TOKEN_NEWS: 'one' }, mock);
  await read('tiktok', 'news', {}, { TIKTOK_TOKEN_NEWS: 'one' }, mock);
  assert.deepEqual(seen, [['GET', 'Bearer one', null], ['GET', 'Bearer two', null],
    ['GET', 'Bearer one', 'v1'], ['POST', 'Bearer one', null], ['POST', 'Bearer one', null]]);
});

test('unvalidated, no-store and Vary-star bodies are not retained; readers are isolated', async () => {
  for (const headers of [{}, { ETag: 'v1', 'Cache-Control': 'no-store' }, { ETag: 'v1', Vary: '*' }]) {
    const read = createReader();
    const mock = async (url, opts) => {
      assert.equal(new Headers(opts.headers).has('if-none-match'), false);
      return new Response(xml('one'), { headers });
    };
    await read('rss', 'news', config(), {}, mock);
    await read('rss', 'news', config(), {}, mock);
  }
  let calls = 0;
  const mock = async (url, opts) => {
    assert.equal(new Headers(opts.headers).has('if-none-match'), false);
    calls++;
    return new Response(xml('one'), { headers: { ETag: 'v1' } });
  };
  await createReader()('rss', 'news', config(), {}, mock);
  await createReader()('rss', 'news', config(), {}, mock);
  assert.equal(calls, 2);
});

test('cache entries are bounded and HTTP size, redirect and timeout protections remain', async () => {
  const read = createReader(), cfg = config();
  const mock = async (url, opts) => {
    assert.equal(opts.redirect, 'error');
    assert.ok(opts.signal instanceof AbortSignal);
    if (url.endsWith('/feed')) assert.equal(new Headers(opts.headers).has('if-none-match'), false);
    return new Response(xml('one'), { headers: { ETag: 'v1' } });
  };
  await read('rss', 'news', cfg, {}, mock);
  for (let i = 0; i < 128; i++) {
    cfg.integrations.rss.news = 'https://example.org/' + i;
    await read('rss', 'news', cfg, {}, mock);
  }
  cfg.integrations.rss.news = 'https://example.org/feed';
  await read('rss', 'news', cfg, {}, mock);
  await assert.rejects(request('https://example.org/', {}, async () => new Response('x'.repeat(2097153))), /2 MiB/);
  await assert.rejects(request('https://example.org/', {}, async () => new Response(null, { status: 304 })), /HTTP 304/);
});

test('retained response payloads are bounded by total bytes as well as entry count', async () => {
  const read = createReader(), cfg = config();
  const body = xml('one') + ' '.repeat(1900000);
  let calls = 0;
  const mock = async (url, opts) => {
    calls++;
    assert.equal(new Headers(opts.headers).has('if-none-match'), false);
    return new Response(body, { headers: { ETag: 'v1' } });
  };
  await read('rss', 'news', cfg, {}, mock);
  for (let i = 0; i < 9; i++) {
    cfg.integrations.rss.news = 'https://example.org/large-' + i;
    await read('rss', 'news', cfg, {}, mock);
  }
  cfg.integrations.rss.news = 'https://example.org/feed';
  await read('rss', 'news', cfg, {}, mock);
  assert.equal(calls, 11);
});

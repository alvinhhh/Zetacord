// Local provider fixtures exercise the real polling scheduler without network access.
const assert = require('node:assert/strict');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const root = process.env.ZETA_BENCH_ROOT || path.resolve(__dirname, '..');
assert.ok(path.isAbsolute(root), 'ZETA_BENCH_ROOT must be an absolute directory');
const feeds = require(path.join(root, 'src/feeds'));
const subscriptions = 40, rounds = 8;
const initialIds = Array.from({ length: 50 }, (_, i) => 'post-' + i);
const document = changed => '<rss><channel>' + (changed ? ['new-post', ...initialIds.slice(0, 49)] : initialIds)
  .map(id => `<item><guid>${id}</guid><title>${id}</title><description>${'Fixture excerpt. '.repeat(60)}</description><link>https://example.org/${id}</link></item>`)
  .join('') + '</channel></rss>';

async function scenario(name, copies, validators) {
  const db = new DatabaseSync(':memory:');
  feeds.init(db);
  let requests = 0, responseBodyBytes = 0, notModified = 0, delivered = 0, changed = false;
  const cfg = { server: { id: 'guild' }, integrations: { rss: {} } };
  const channels = new Map();
  const insert = db.prepare("INSERT INTO feed_subscriptions(guild,channel,kind,account,seen,next_check) VALUES('guild',?,'rss',?,?,0)");
  for (let i = 0; i < subscriptions; i++) {
    const source = 'source-' + Math.floor(i / copies);
    cfg.integrations.rss[source] = `https://fixture.invalid/${source}`;
    insert.run(String(i), source, JSON.stringify(initialIds));
    channels.set(String(i), { isSendable: () => true, send: async () => { delivered++; } });
  }
  const c = { db, config: cfg, client: { guilds: { cache: new Map([['guild', { channels: { cache: channels } }]]) } } };
  const original = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    assert.ok(url.startsWith('https://fixture.invalid/'), 'Unexpected provider URL');
    requests++;
    const etag = changed ? 'version-2' : 'version-1';
    if (validators && new Headers(opts.headers).get('if-none-match') === etag) {
      notModified++;
      return new Response(null, { status: 304 });
    }
    const body = document(changed);
    responseBodyBytes += Buffer.byteLength(body);
    return new Response(body, { headers: validators ? { ETag: etag } : {} });
  };
  const cpuStart = process.cpuUsage(), start = performance.now();
  try {
    for (let round = 0; round < rounds; round++) {
      changed = round === rounds - 1;
      const now = round * 180000;
      // Drain the existing four-subscription budget, as successive ticks would.
      for (let batch = 0; batch < subscriptions / 4; batch++) await feeds.tick(c.client, c, now);
    }
    assert.equal(delivered, subscriptions, 'Every subscriber receives the changed post exactly once');
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feed_subscriptions WHERE error IS NOT NULL').get().n, 0);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM feed_subscriptions WHERE next_check=?').get(rounds * 180000).n, subscriptions);
    const cpu = process.cpuUsage(cpuStart);
    return { name, subscriptions, sources: subscriptions / copies, rounds, requests, responseBodyBytes, notModified,
      delivered, elapsedMs: +(performance.now() - start).toFixed(2), cpuMs: +((cpu.user + cpu.system) / 1000).toFixed(2) };
  } finally {
    globalThis.fetch = original;
    db.close();
  }
}

(async () => {
  const results = [];
  results.push(await scenario('shared_without_validators', 4, false));
  results.push(await scenario('shared_with_validators', 4, true));
  results.push(await scenario('unique_with_validators', 1, true));
  process.stdout.write(JSON.stringify({ root, measurement: 'Mock HTTP response body bytes; excludes transport headers and compression. Same scheduler limits and delivery behavior.', results }, null, 2) + '\n');
})().catch(error => { console.error(error); process.exitCode = 1; });

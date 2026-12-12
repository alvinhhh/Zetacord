const { test } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { DatabaseSync } = require('node:sqlite');
const dashboardModule = require('../src/dashboard');
const store = require('../src/engagement/store');

const GUILD = '123456789012345678';
const USER = '223456789012345678';
const OTHER = '323456789012345678';
const ORIGIN = 'https://control.example.test';
const config = { client: { applicationId: '423456789012345678' }, server: { id: GUILD } };
const env = { DISCORD_DASHBOARD_ORIGIN: ORIGIN, DISCORD_DASHBOARD_CLIENT_SECRET: 'server-secret', DISCORD_DASHBOARD_PORT: '0' };
async function fixture(t, changes = {}) {
  const db = new DatabaseSync(':memory:'); store.init(db);
  let clock = 1_800_000_000_000; let allowed = true; let memberError = false; let oauthError = false;
  const checks = []; const exchanges = [];
  const client = { guilds: { async fetch(id) {
    assert.equal(id, GUILD);
    return { roles: { async fetch() { checks.push('roles'); } }, members: { async fetch(options) {
      assert.deepEqual(options, { user: USER, force: true }); checks.push('member');
      if (memberError) throw new Error('Member left.');
      return { permissions: { has(bit) { assert.equal(bit, 32n); return allowed; } } };
    } } };
  } } };
  const fetchImpl = async (url, options) => {
    assert.equal(options.redirect, 'error'); assert.ok(options.signal);
    if (oauthError) return { ok: false };
    if (url.endsWith('/oauth2/token')) {
      exchanges.push(new URLSearchParams(options.body));
      return { ok: true, async json() { return { access_token: 'private-access-token', refresh_token: 'private-refresh-token', token_type: 'Bearer' }; } };
    }
    assert.equal(url, 'https://discord.com/api/v10/users/@me');
    assert.equal(options.headers.Authorization, 'Bearer private-access-token');
    return { ok: true, async json() { return { id: USER, username: '<script>private</script>' }; } };
  };
  const app = dashboardModule.createDashboard({ db, config, client, env: { ...env, ...changes }, fetchImpl, now: () => clock });
  const address = await app.start();
  t.after(async () => { await app.stop(); db.close(); });
  function request(path, { method = 'GET', cookie, body, headers = {} } = {}) {
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: address.port, path, method,
        headers: { Host: 'control.example.test', ...(cookie ? { Cookie: cookie } : {}), ...(body !== undefined ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}), ...headers } }, res => {
        const chunks = [];
        res.on('data', chunk => chunks.push(chunk));
        res.on('end', () => {
          const bytes = Buffer.concat(chunks);
          resolve({ status: res.statusCode, headers: res.headers, bytes, body: bytes.toString() });
        });
      }); req.on('error', reject); req.end(body);
    });
  }
  async function begin() {
    const response = await request('/login');
    assert.equal(response.status, 303);
    const url = new URL(response.headers.location);
    return { response, url, state: url.searchParams.get('state'), cookie: response.headers['set-cookie'][0].split(';')[0] };
  }
  async function login() {
    const initial = await begin();
    const response = await request(`/oauth/callback?state=${initial.state}&code=one-use-code`, { cookie: initial.cookie });
    assert.equal(response.status, 303);
    const session = response.headers['set-cookie'].find(value => value.startsWith('__Host-zetacord_session='));
    return { cookie: session.split(';')[0], response, initial };
  }
  async function csrf(cookie) {
    const response = await request('/settings', { cookie });
    return response.body.match(/name="csrf" value="([^"]+)"/)[1];
  }
  return { db, app, request, begin, login, csrf, checks, exchanges,
    revoke() { allowed = false; }, leave() { memberError = true; }, failOAuth() { oauthError = true; }, advance(ms) { clock += ms; } };
}

test('dashboard is optional and rejects unsafe or incomplete configuration', async () => {
  assert.equal(dashboardModule.createDashboard({ config, env: {} }).enabled, false);
  assert.deepEqual(dashboardModule.commands, []);
  for (const invalid of ['http://control.example.test', 'https://control.example.test/path', 'https://user:pass@control.example.test', 'https://control.example.test?next=bad']) {
    assert.throws(() => dashboardModule.createDashboard({ config, env: { ...env, DISCORD_DASHBOARD_ORIGIN: invalid } }), /HTTPS origin/);
  }
  assert.throws(() => dashboardModule.createDashboard({ config, env: { ...env, DISCORD_DASHBOARD_HOST: '0.0.0.0' } }), /127.0.0.1/);
  assert.throws(() => dashboardModule.createDashboard({ config, env: { ...env, DISCORD_DASHBOARD_CLIENT_SECRET: '' } }), /CLIENT_SECRET/);
});

test('public routes provide sign-in with restrictive headers and no data access', async t => {
  const f = await fixture(t);
  const response = await f.request('/');
  assert.equal(response.status, 200); assert.match(response.body, /Sign in with Discord/);
  assert.doesNotMatch(response.body, /Tracked members/); assert.equal(f.checks.length, 0);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(response.headers['content-security-policy'], /frame-ancestors 'none'/);
  assert.equal((await f.request('/', { headers: { Host: 'attacker.test' } })).status, 400);
  assert.equal((await f.request('/', { method: 'DELETE' })).status, 405);
  assert.equal((await f.request('/settings/xp', { method: 'POST', body: 'amount=20&cooldown=30', headers: { Origin: ORIGIN } })).status, 401);
  const css = await f.request('/assets/dashboard.css');
  assert.equal(css.status, 200); assert.match(css.headers['content-type'], /text\/css/);
});

test('OAuth state is browser-bound, single-use, short-lived and uses PKCE', async t => {
  const f = await fixture(t);
  const initial = await f.begin();
  assert.equal(initial.url.origin, 'https://discord.com');
  assert.equal(initial.url.searchParams.get('scope'), 'identify');
  assert.equal(initial.url.searchParams.get('redirect_uri'), `${ORIGIN}/oauth/callback`);
  assert.equal(initial.url.searchParams.get('code_challenge_method'), 'S256');
  assert.ok(initial.url.searchParams.get('code_challenge'));
  assert.match(initial.response.headers['set-cookie'][0], /HttpOnly; Secure; SameSite=Lax/);
  const callback = `/oauth/callback?state=${initial.state}&code=code`;
  assert.equal((await f.request(callback, { cookie: '__Host-zetacord_login=other-browser' })).status, 400);
  assert.equal((await f.request(callback, { cookie: initial.cookie })).status, 400);
  assert.equal(f.exchanges.length, 0);
  const expired = await f.begin(); f.advance(300_001);
  assert.equal((await f.request(`/oauth/callback?state=${expired.state}&code=code`, { cookie: expired.cookie })).status, 400);
  const successful = await f.login();
  assert.equal(f.exchanges[0].get('client_secret'), 'server-secret');
  assert.ok(f.exchanges[0].get('code_verifier'));
  assert.equal(f.exchanges[0].get('redirect_uri'), `${ORIGIN}/oauth/callback`);
  assert.doesNotMatch(JSON.stringify(successful.response), /private-access-token|private-refresh-token|server-secret/);
  assert.equal((await f.request(`/oauth/callback?state=${successful.initial.state}&code=code`, { cookie: successful.initial.cookie })).status, 400);
});

test('login requires current guild management permission and handles Discord failure', async t => {
  const f = await fixture(t); f.revoke();
  const initial = await f.begin();
  assert.equal((await f.request(`/oauth/callback?state=${initial.state}&code=code`, { cookie: initial.cookie })).status, 403);
  f.failOAuth(); const second = await f.begin();
  const failed = await f.request(`/oauth/callback?state=${second.state}&code=code`, { cookie: second.cookie });
  assert.equal(failed.status, 503); assert.doesNotMatch(failed.body, /private-access-token|server-secret/);
});

test('overview and activity show guild-scoped real SQLite data and escape ledger values', async t => {
  const f = await fixture(t);
  store.optIn(f.db, GUILD, USER, true); store.configureXP(f.db, GUILD, true, 15, 60_000);
  store.earnXP(f.db, GUILD, USER, 1_800_000_000_000);
  store.claim(f.db, GUILD, USER, 'daily', 1_800_000_000_000);
  store.optIn(f.db, OTHER, USER, true); store.adjustPoints(f.db, OTHER, USER, 999999);
  f.db.prepare('INSERT INTO engagement_receipts VALUES (?,?,?,?,?,?)').run(GUILD, 'receipt', '<script>alert(1)</script>', USER, '{}', 1_800_000_000_000);
  const session = await f.login();
  const overview = await f.request('/', { cookie: session.cookie });
  assert.equal(overview.status, 200); assert.match(overview.body, /Tracked members/); assert.match(overview.body, /Total XP/);
  assert.match(overview.body, /<strong>15<\/strong>/); assert.match(overview.body, /<strong>100<\/strong>/);
  assert.doesNotMatch(overview.body, /999,999|<script>/);
  const ledger = await f.request('/activity', { cookie: session.cookie });
  assert.match(ledger.body, /&lt;script&gt;alert/); assert.match(ledger.body, /not individually recorded/);
  assert.equal((await f.request('/activity?page=-1', { cookie: session.cookie })).status, 400);
  assert.equal((await f.request('/missing', { cookie: session.cookie })).status, 404);
  assert.equal(f.checks.filter(check => check === 'roles').length, f.checks.filter(check => check === 'member').length);
});

test('settings require exact origin and CSRF then persist validated changes and a receipt', async t => {
  const f = await fixture(t); const session = await f.login(); const csrf = await f.csrf(session.cookie);
  const post = (body, origin = ORIGIN) => f.request('/settings/xp', { method: 'POST', cookie: session.cookie, body, headers: { Origin: origin } });
  assert.equal((await post(`csrf=${csrf}&enabled=on&amount=20&cooldown=30`, 'https://attacker.test')).status, 403);
  assert.equal((await post('csrf=wrong&amount=20&cooldown=30')).status, 403);
  assert.equal((await post(`csrf=${csrf}&amount=101&cooldown=30`)).status, 400);
  assert.equal((await post(`csrf=${csrf}&amount=20&cooldown=14`)).status, 400);
  assert.equal((await post(`csrf=${csrf}&amount=20&amount=21&cooldown=30`)).status, 400);
  assert.equal((await f.request('/settings/xp', { method: 'POST', cookie: session.cookie,
    body: `csrf=${csrf}&amount=20&cooldown=30`, headers: { Origin: ORIGIN, 'Content-Type': 'application/json' } })).status, 400);
  assert.equal(store.settings(f.db, GUILD).xp_enabled, 0);
  const saved = await post(`csrf=${csrf}&enabled=on&amount=20&cooldown=30`);
  assert.equal(saved.status, 303); assert.equal(saved.headers.location, '/settings?saved=1');
  assert.deepEqual({ ...store.settings(f.db, GUILD) }, { guild_id: GUILD, xp_enabled: 1, xp_amount: 20, xp_cooldown: 30_000 });
  const receipt = f.db.prepare('SELECT * FROM engagement_receipts').get();
  assert.equal(receipt.user_id, USER); assert.equal(receipt.action, 'dashboard:xp-settings');
  assert.equal((await post(`csrf=${csrf}&amount=10&cooldown=60`)).status, 303);
  assert.equal(store.settings(f.db, GUILD).xp_enabled, 0);
});

test('every management request refreshes permissions and revocation invalidates sessions', async t => {
  const f = await fixture(t); const session = await f.login(); const csrf = await f.csrf(session.cookie);
  f.revoke();
  const denied = await f.request('/settings/xp', { method: 'POST', cookie: session.cookie, body: `csrf=${csrf}&amount=20&cooldown=30`, headers: { Origin: ORIGIN } });
  assert.equal(denied.status, 403); assert.equal(store.settings(f.db, GUILD).xp_enabled, 0);
  assert.match(denied.headers['set-cookie'][0], /Max-Age=0/);
  assert.match((await f.request('/', { cookie: session.cookie })).body, /Sign in with Discord/);
});

test('guild departure, expiry and POST logout end access without GET mutation', async t => {
  const f = await fixture(t); const session = await f.login();
  const csrf = await f.csrf(session.cookie);
  assert.equal((await f.request('/logout', { cookie: session.cookie })).status, 404);
  const logout = await f.request('/logout', { method: 'POST', cookie: session.cookie, body: `csrf=${csrf}`, headers: { Origin: ORIGIN } });
  assert.equal(logout.status, 303); assert.match(logout.headers['set-cookie'][0], /Max-Age=0/);
  assert.match((await f.request('/', { cookie: session.cookie })).body, /Sign in with Discord/);
  const expired = await f.login(); f.advance(3_600_001);
  assert.match((await f.request('/', { cookie: expired.cookie })).body, /Sign in with Discord/);
  const departed = await f.login(); f.leave();
  assert.equal((await f.request('/', { cookie: departed.cookie })).status, 403);
});

test('authorized shop and giveaway forms share Discord command state and escape submitted labels',async t=>{
  const f=await fixture(t),{cookie}=await f.login(),csrf=await f.csrf(cookie);
  const post=(path,fields)=>f.request(path,{method:'POST',headers:{Origin:ORIGIN},cookie,body:new URLSearchParams({csrf,...fields}).toString()});
  assert.equal((await post('/shop/save',{id:'rope',name:'<Rope>',price:'20'})).status,303);
  const shop=await f.request('/shop',{cookie});
  assert.match(shop.body,/&lt;Rope&gt;/);assert.equal(store.shop(f.db,GUILD)[0].price,20);
  assert.equal((await post('/giveaways/style',{color:'#aabbcc',label:'Join',emoji:'🎁'})).status,303);
  assert.equal(store.giveawaySettings(f.db,GUILD).color,0xaabbcc);
  assert.match((await f.request('/giveaways',{cookie})).body,/Join/);
  assert.equal((await post('/shop/remove',{id:'rope'})).status,303);
  assert.equal(store.shop(f.db,GUILD).length,0);
  assert.equal((await post('/shop/save',{id:'bad',name:'Bad',price:'-10'})).status,400);
  f.revoke();
  assert.equal((await post('/shop/save',{id:'key',name:'Key',price:'5'})).status,403);
});

test('dashboard empty states, navigation and stale activity pages give a recovery path', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login();
  const overview = await f.request('/', { cookie });
  assert.match(overview.body, /Message XP<\/h2><strong>Off/);
  assert.match(overview.body, /No recorded activity yet/);
  assert.match(overview.body, /href="#main">Skip to content/);
  assert.match(overview.body, /href="\/" aria-current="page"/);
  assert.match((await f.request('/shop', { cookie })).body, /No items yet.*\/economy shop/);
  assert.match((await f.request('/settings', { cookie })).body, /\/xp enroll/);
  assert.match((await f.request('/giveaways', { cookie })).body, /Existing giveaways keep/);
  const empty = await f.request('/activity?page=10000', { cookie });
  assert.match(empty.body, /Return to recent activity/);
  assert.doesNotMatch(empty.body, /page=10001/);
  const css = await f.request('/assets/dashboard.css');
  assert.match(css.body, /:focus-visible/);
  assert.match(css.body, /@media\(max-width:650px\)/);
});

test('a real dashboard save produces one scoped confirmation, readable ledger units and grouped totals', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login(), csrf = await f.csrf(cookie);
  const path = '/settings?saved=1';
  assert.doesNotMatch((await f.request(path, { cookie })).body, /role="status"/);
  const save = await f.request('/settings/xp', { method: 'POST', cookie, headers: { Origin: ORIGIN },
    body: `csrf=${csrf}&enabled=on&amount=25&cooldown=60` });
  assert.equal(save.headers.location, path);
  assert.doesNotMatch((await f.request('/giveaways?saved=1', { cookie })).body, /role="status"/);
  const result = await f.request(path, { cookie });
  assert.match(result.body, /role="status">XP settings saved. Message XP is on/);
  assert.doesNotMatch((await f.request(path, { cookie })).body, /role="status"/);
  store.adjustPoints(f.db, GUILD, USER, 123456);
  assert.match((await f.request('/', { cookie })).body, /123,456/);
  const ledger = await f.request('/activity', { cookie });
  assert.match(ledger.body, /<time datetime="2027-01-15T08:00:00.000Z">2027-01-15 08:00:00<\/time>/);
  assert.match(ledger.body, /<td>XP settings<\/td><td>Enabled · Amount 25 · 60s cooldown/);
  assert.doesNotMatch(ledger.body, /60000|dashboard:xp-settings/);
});

test('invalid submissions keep escaped form input and current navigation after origin and CSRF checks', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login(), csrf = await f.csrf(cookie);
  const post = (path, values) => f.request(path, { method: 'POST', cookie, headers: { Origin: ORIGIN },
    body: new URLSearchParams({ csrf, ...values }).toString() });
  const bad = '"><script>alert(1)</script>';
  const cases = [
    ['/settings/xp', { enabled: 'on', amount: '22', cooldown: '12' }, /name="amount"[^>]+value="22"/],
    ['/shop/save', { id: 'game', name: bad, price: '0' }, /value="&quot;&gt;&lt;script&gt;alert/],
    ['/giveaways/style', { color: 'oops', emoji: '🎁', label: bad }, /value="🎁"/],
  ];
  for (const [path, data, pattern] of cases) {
    const response = await post(path, data);
    assert.equal(response.status, 400);
    assert.match(response.body, /role="alert"/);
    assert.match(response.body, /aria-current="page"/);
    assert.match(response.body, pattern);
    assert.ok(response.body.includes(`action="${path}"`));
    assert.doesNotMatch(response.body, /<script>|server-secret|private-access-token/);
  }
  const rejected = await post('/shop/save', { id: 'rope', name: 'DoNotEcho', price: '2', csrf: 'wrong' });
  assert.equal(rejected.status, 403);
  assert.doesNotMatch(rejected.body, /DoNotEcho|name="csrf"/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM engagement_receipts').get().n, 0);
  assert.equal(store.shop(f.db, GUILD).length, 0);
  assert.equal(store.settings(f.db, GUILD).xp_enabled, 0);
});

test('shop edit links load only current guild items and removal requires an explicit form submission', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login(), csrf = await f.csrf(cookie);
  store.stock(f.db, GUILD, 'rope', 'Rope & "tools"', 20);
  store.stock(f.db, OTHER, 'elsewhere', 'PRIVATE', 30);
  const shop = await f.request('/shop', { cookie });
  assert.match(shop.body, /href="\/shop\?edit=rope#item-editor"/);
  assert.match(shop.body, /<details><summary aria-label="Remove rope">Remove/);
  assert.match(shop.body, /<form action="\/shop\/remove" method="post">/);
  const edit = await f.request('/shop?edit=rope', { cookie });
  assert.match(edit.body, /value="rope" readonly/);
  assert.match(edit.body, /value="Rope &amp; &quot;tools&quot;"/);
  assert.match(edit.body, /name="price"[^>]*value="20"/);
  assert.match(edit.body, /href="\/shop">Cancel/);
  const other = await f.request('/shop?edit=elsewhere', { cookie });
  assert.equal(other.status, 404);
  assert.doesNotMatch(other.body, /PRIVATE/);
  assert.match(other.body, /href="\/shop">Shop/);
  assert.equal(store.shop(f.db, GUILD).length, 1);
  f.revoke();
  const denied = await f.request('/shop/remove', { cookie, method: 'POST', headers: { Origin: ORIGIN }, body: `csrf=${csrf}&id=rope` });
  assert.equal(denied.status, 403);
  assert.equal(store.shop(f.db, GUILD).length, 1);
});

test('activity pages contain complete ordered rows and omit private receipt fields', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login();
  const insert = f.db.prepare('INSERT INTO engagement_receipts VALUES (?,?,?,?,?,?)');
  for (let index = 0; index < 51; index++) {
    insert.run(GUILD, String(index), 'economy:daily', USER, JSON.stringify({ coins: index, private: 'SECRET' }), 1800000000123 + index);
  }
  const first = await f.request('/activity', { cookie });
  assert.match(first.body, /rel="next" href="\/activity\?page=2"/);
  assert.equal(first.body.match(/<td>Daily claim<\/td>/g).length, 50);
  assert.match(first.body, /Coins 50/);
  assert.doesNotMatch(first.body, /Coins 0<|SECRET|\.123Z UTC/);
  const second = await f.request('/activity?page=2', { cookie });
  assert.match(second.body, /rel="prev" href="\/activity\?page=1"/);
  assert.match(second.body, /Coins 0</);
  assert.doesNotMatch(second.body, /rel="next"|SECRET/);
});

test('a stale shop removal is explained without a second receipt or false success notice', async t => {
  const f = await fixture(t);
  const { cookie } = await f.login(), csrf = await f.csrf(cookie);
  store.stock(f.db, GUILD, 'rope', 'Rope', 20);
  const remove = () => f.request('/shop/remove', { cookie, method: 'POST', headers: { Origin: ORIGIN }, body: `csrf=${csrf}&id=rope` });
  assert.equal((await remove()).status, 303);
  assert.match((await f.request('/shop?saved=1', { cookie })).body, /Removed item rope/);
  const second = await remove();
  assert.equal(second.status, 400);
  assert.match(second.body, /role="alert".*no longer in the shop/);
  assert.doesNotMatch(second.body, /role="status"/);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM engagement_receipts').get().n, 1);
});

test('only the content-versioned stylesheet is immutable and compressed', async t => {
  const f = await fixture(t);
  const page = await f.request('/', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['content-encoding'], undefined);
  const path = page.body.match(/href="(\/assets\/dashboard\.css\?v=[a-f0-9]+)"/)[1];
  const plain = await f.request(path, { headers: { 'Accept-Encoding': 'gzip;q=0' } });
  const zipped = await f.request(path, { headers: { 'Accept-Encoding': 'br, gzip' } });
  assert.equal(zipped.headers['content-encoding'], 'gzip');
  assert.match(zipped.headers['cache-control'], /immutable/);
  assert.equal(zipped.headers.vary, 'Accept-Encoding');
  assert.equal(plain.headers['content-encoding'], undefined);
  assert.deepEqual(require('node:zlib').gunzipSync(zipped.bytes), plain.bytes);
  assert.ok(zipped.bytes.length < plain.bytes.length / 2);
  const unchanged = await f.request(path, { headers: { 'If-None-Match': zipped.headers.etag } });
  assert.equal(unchanged.status, 304);
  assert.equal(unchanged.bytes.length, 0);
  assert.doesNotMatch((await f.request(path + 'old')).headers['cache-control'], /immutable/);
});

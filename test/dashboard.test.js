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
        let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: text }));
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

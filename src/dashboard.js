const http = require('node:http');
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const engagement = require('./engagement/store');
const { render, stylesheet } = require('./dashboard/views');

const SESSION_COOKIE = '__Host-zetacord_session';
const LOGIN_COOKIE = '__Host-zetacord_login';
const FIVE_MINUTES = 300_000;
const SESSION_LIFETIME = 3_600_000;
const token = () => randomBytes(32).toString('base64url');
const hash = value => createHash('sha256').update(value).digest('base64url');
function equal(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}
function cookies(req) {
  const result = {};
  for (const item of (req.headers.cookie || '').split(';')) {
    const at = item.indexOf('=');
    if (at > 0) result[item.slice(0, at).trim()] = item.slice(at + 1).trim();
  }
  return result;
}
const cookie = (name, value, age) => `${name}=${value}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${age}`;
class DashboardSettingsError extends Error {
  constructor(message) { super(message); this.startupMessage='Dashboard unavailable. '+message; }
}
function options(config, env) {
  if (!env.DISCORD_DASHBOARD_ORIGIN) return null;
  let origin;
  try { origin = new URL(env.DISCORD_DASHBOARD_ORIGIN); } catch { throw new DashboardSettingsError('Set DISCORD_DASHBOARD_ORIGIN to an HTTPS origin.'); }
  if (origin.protocol !== 'https:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
    throw new DashboardSettingsError('DISCORD_DASHBOARD_ORIGIN must be an HTTPS origin without a path, credentials, query or fragment.');
  }
  const host = env.DISCORD_DASHBOARD_HOST || '127.0.0.1';
  const port = Number(env.DISCORD_DASHBOARD_PORT || 3838);
  if (!['127.0.0.1', '::1'].includes(host)) throw new DashboardSettingsError('The dashboard must listen on 127.0.0.1 or ::1.');
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new DashboardSettingsError('Invalid dashboard port.');
  const clientId = config.client.applicationId || env.DISCORD_APPLICATION_ID;
  if (!clientId || !env.DISCORD_DASHBOARD_CLIENT_SECRET || !config.server.id) {
    throw new DashboardSettingsError('Configure DISCORD_APPLICATION_ID, DISCORD_DASHBOARD_CLIENT_SECRET and DISCORD_GUILD_ID for the dashboard.');
  }
  return { origin: origin.origin, authority: origin.host, host, port, clientId, secret: env.DISCORD_DASHBOARD_CLIENT_SECRET, guildId: config.server.id };
}

function createDashboard({ client, config, db, env = process.env, fetchImpl = globalThis.fetch, now = Date.now }) {
  const settings = options(config, env);
  if (!settings) return { enabled: false, start: async () => {}, stop: async () => {} };
  if (!db) throw new Error('The dashboard requires the shared SQLite database.');
  const states = new Map(); const sessions = new Map();
  let loginWindow = { at: now(), count: 0 };
  const redirectUri = `${settings.origin}/oauth/callback`;
  function prune() {
    for (const [key, entry] of states) if (entry.expires <= now()) states.delete(key);
    for (const [key, entry] of sessions) if (entry.expires <= now()) sessions.delete(key);
  }
  async function manager(userId) {
    try {
      const guild = await client.guilds.fetch(settings.guildId);
      // Refresh roles as well as membership so permission revocations take effect.
      await guild.roles.fetch();
      const member = await guild.members.fetch({ user: userId, force: true });
      return !!member && member.permissions.has(32n);
    } catch { return false; }
  }
  async function discord(url, request = {}) {
    const response = await fetchImpl(url, { ...request, signal: AbortSignal.timeout(10_000), redirect: 'error' });
    if (!response.ok) throw new Error('Discord authentication failed.');
    return response.json();
  }
  function send(res, status, body, type = 'text/html; charset=utf-8') {
    res.writeHead(status, { 'Content-Type': type }); res.end(body);
  }
  function redirect(res, location) { res.writeHead(303, { Location: location }); res.end(); }
  async function form(req) {
    if ((req.headers['content-type'] || '').split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') throw new Error('Invalid form.');
    let body = '';
    for await (const chunk of req) {
      body += chunk;
      if (Buffer.byteLength(body) > 4096) throw new Error('Form is too large.');
    }
    const values = new URLSearchParams(body);
    for (const key of values.keys()) if (values.getAll(key).length !== 1) throw new Error('Invalid form.');
    return values;
  }
  function data(page) {
    const guild = settings.guildId;
    const totals = db.prepare(`SELECT COUNT(*) AS members, COALESCE(SUM(opted_in),0) AS opted_in,
      COALESCE(SUM(xp),0) AS xp, COALESCE(SUM(points),0) AS points, COALESCE(SUM(coins),0) AS coins,
      COALESCE(SUM(daily_at >= ?),0) AS daily, COALESCE(SUM(work_at >= ?),0) AS work
      FROM engagement_members WHERE guild_id=?`).get(now() - 86_400_000, now() - 86_400_000, guild);
    const activity = db.prepare(`SELECT created_at,user_id,action,result FROM engagement_receipts
      WHERE guild_id=? ORDER BY created_at DESC,interaction_id DESC LIMIT 51 OFFSET ?`).all(guild, (page - 1) * 50);
    return { totals, xp: engagement.settings(db, guild), activity: activity.slice(0, 50), more: activity.length > 50 };
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const fail = (status, message) => send(res, status, render({ error: message }));
    try {
      if (req.headers.host !== settings.authority) return fail(400, 'Invalid request host.');
      if (!req.url.startsWith('/') || req.url.startsWith('//')) return fail(400, 'Invalid request.');
      const url = new URL(req.url, settings.origin);
      if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return fail(405, 'Method not allowed.'); }
      prune();
      if (req.method === 'GET' && url.pathname === '/assets/dashboard.css') return send(res, 200, stylesheet, 'text/css; charset=utf-8');
      const browser = cookies(req);
      if (req.method === 'GET' && url.pathname === '/login') {
        if (now() - loginWindow.at >= 60_000) loginWindow = { at: now(), count: 0 };
        if (++loginWindow.count > 60 || states.size >= 500) return fail(429, 'Too many sign-in attempts. Try again shortly.');
        const state = token(); const binding = token(); const verifier = token();
        states.set(hash(state), { binding: hash(binding), verifier, expires: now() + FIVE_MINUTES });
        res.setHeader('Set-Cookie', cookie(LOGIN_COOKIE, binding, 300));
        const auth = new URL('https://discord.com/oauth2/authorize');
        auth.search = new URLSearchParams({ client_id: settings.clientId, redirect_uri: redirectUri, response_type: 'code', scope: 'identify', state, code_challenge: hash(verifier), code_challenge_method: 'S256' }).toString();
        return redirect(res, auth.href);
      }
      if (req.method === 'GET' && url.pathname === '/oauth/callback') {
        const state = url.searchParams.get('state') || '';
        const entry = states.get(hash(state));
        states.delete(hash(state));
        res.setHeader('Set-Cookie', cookie(LOGIN_COOKIE, '', 0));
        if (!entry || !equal(entry.binding, hash(browser[LOGIN_COOKIE] || '')) || !url.searchParams.get('code') || url.searchParams.has('error')) return fail(400, 'Sign-in expired or was declined. Start sign-in again.');
        const auth = await discord('https://discord.com/api/v10/oauth2/token', {
          method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams({ client_id: settings.clientId, client_secret: settings.secret, code: url.searchParams.get('code'), grant_type: 'authorization_code', redirect_uri: redirectUri, code_verifier: entry.verifier }).toString(),
        });
        if (typeof auth.access_token !== 'string' || auth.token_type?.toLowerCase() !== 'bearer') throw new Error('Discord authentication failed.');
        const user = await discord('https://discord.com/api/v10/users/@me', { headers: { Authorization: `Bearer ${auth.access_token}` } });
        if (!/^\d{17,20}$/.test(user.id) || !await manager(user.id)) return fail(403, 'Manage Server permission is required in the configured server.');
        if (sessions.size >= 500) return fail(503, 'Sign-in capacity reached. Try again later.');
        if (browser[SESSION_COOKIE]) sessions.delete(hash(browser[SESSION_COOKIE]));
        const sessionId = token();
        sessions.set(hash(sessionId), { userId: user.id, csrf: token(), expires: now() + SESSION_LIFETIME });
        res.setHeader('Set-Cookie', [cookie(LOGIN_COOKIE, '', 0), cookie(SESSION_COOKIE, sessionId, SESSION_LIFETIME / 1000)]);
        return redirect(res, '/');
      }
      const session = sessions.get(hash(browser[SESSION_COOKIE] || ''));
      if (!session) {
        if (req.method !== 'GET') return fail(401, 'Sign in again.');
        return send(res, 200, render({ signedOut: true }));
      }
      if (!await manager(session.userId)) {
        sessions.delete(hash(browser[SESSION_COOKIE]));
        res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
        return fail(403, 'Manage Server permission is required in the configured server.');
      }
      if (req.method === 'POST') {
        if (req.headers.origin !== settings.origin) return fail(403, 'Invalid request origin.');
        let values;
        try { values = await form(req); } catch { return fail(400, 'Invalid form.'); }
        if (!equal(values.get('csrf'), session.csrf)) return fail(403, 'Invalid form token. Reload the page and try again.');
        if (url.pathname === '/logout') {
          sessions.delete(hash(browser[SESSION_COOKIE]));
          res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
          return redirect(res, '/');
        }
        if (['/shop/save','/shop/remove','/giveaways/style'].includes(url.pathname)) {
          const guild=settings.guildId;
          try {
            engagement.once(db,guild,'dashboard:'+token(),session.userId,'dashboard:'+url.pathname.slice(1),now(),()=>{
              if (url.pathname==='/giveaways/style') return engagement.configureGiveaways(db,guild,{
                color:values.get('color') || 'none',label:values.get('label') || '',emoji:values.get('emoji') || 'none'
              });
              const key=values.get('id') || '';
              if (!/^[a-z0-9_-]{1,24}$/.test(key)) throw new engagement.InputError('Enter a valid item ID.');
              if (url.pathname==='/shop/remove') return engagement.removeItem(db,guild,key);
              return engagement.stock(db,guild,key,values.get('name'),Number(values.get('price')));
            });
          } catch (error) {
            if (error instanceof engagement.InputError) return fail(400,error.message);
            throw error;
          }
          return redirect(res,url.pathname.startsWith('/shop/')?'/shop?saved=1':'/giveaways?saved=1');
        }
        if (url.pathname !== '/settings/xp') return fail(404, 'Page not found.');
        const amount = Number(values.get('amount')); const cooldown = Number(values.get('cooldown')) * 1000;
        const enabled = values.get('enabled');
        if (!['on', null].includes(enabled) || !/^\d{1,3}$/.test(values.get('amount') || '') || !/^\d{1,4}$/.test(values.get('cooldown') || '')) return fail(400, 'Enter valid XP settings.');
        try {
          engagement.once(db, settings.guildId, `dashboard:${token()}`, session.userId, 'dashboard:xp-settings', now(),
            () => engagement.configureXP(db, settings.guildId, enabled === 'on', amount, cooldown));
        } catch (error) {
          if (error instanceof engagement.InputError) return fail(400, error.message);
          throw error;
        }
        return redirect(res, '/settings?saved=1');
      }
      if (!['/', '/settings', '/activity', '/shop', '/giveaways'].includes(url.pathname)) return fail(404, 'Page not found.');
      const page = Number(url.searchParams.get('page') || 1);
      if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) return fail(400, 'Invalid activity page.');
      const extra=url.pathname==='/shop'?{items:engagement.shop(db,settings.guildId)}:
        url.pathname==='/giveaways'?{style:engagement.giveawaySettings(db,settings.guildId)}:{};
      send(res, 200, render({ ...data(page),...extra, route: url.pathname, page, saved: url.searchParams.get('saved') === '1', csrf: session.csrf, userId: session.userId }));
    } catch {
      if (!res.headersSent) fail(503, 'Dashboard unavailable. Try again shortly.');
      else res.end();
    }
  });
  server.requestTimeout = 15_000;
  server.headersTimeout = 10_000;
  return {
    enabled: true, server,
    async start() { await new Promise((resolve, reject) => { server.once('error', reject); server.listen(settings.port, settings.host, () => { server.removeListener('error', reject); resolve(); }); }); return server.address(); },
    async stop() { states.clear(); sessions.clear(); if (server.listening) await new Promise((resolve, reject) => { server.close(error => error ? reject(error) : resolve()); server.closeAllConnections(); }); },
  };
}
async function ready(client, context) {
  const dashboard = createDashboard({ client, config: context.config, db: context.db });
  try { await dashboard.start(); }
  catch(error) {
    if(error.code==='EADDRINUSE') throw new DashboardSettingsError('Choose an unused DISCORD_DASHBOARD_PORT.');
    throw new DashboardSettingsError('Check the dashboard bind address and port.');
  }
  return dashboard;
}
module.exports = { commands: [], init: engagement.init, ready, createDashboard };

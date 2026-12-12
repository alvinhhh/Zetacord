const http = require('node:http');
const { randomBytes, createHash, timingSafeEqual } = require('node:crypto');
const engagement = require('./engagement/store');
const { render, stylesheet, styleVersion } = require('./dashboard/views');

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
  let compressedStyles;
  function sendStyles(req, res, url) {
    // This single public asset contains no per-request or session data.
    const tag = `W/"${styleVersion}"`;
    res.setHeader('Cache-Control', url.search === '?v=' + styleVersion
      ? 'public, max-age=31536000, immutable' : 'public, max-age=0, must-revalidate');
    res.setHeader('Vary', 'Accept-Encoding');
    res.setHeader('ETag', tag);
    const tags = req.headers['if-none-match']?.split(',').map(value => value.trim());
    if (tags?.includes(tag) || tags?.includes('*')) {
      res.writeHead(304);
      return res.end();
    }
    const gzip = req.headers['accept-encoding']?.split(',').some(value =>
      /^\s*gzip\s*(?:;\s*q=(?:1(?:\.0{0,3})?|0\.\d{0,2}[1-9]\d{0,2}))?\s*$/i.test(value));
    if (gzip) {
      compressedStyles ??= require('node:zlib').gzipSync(stylesheet);
      res.setHeader('Content-Encoding', 'gzip');
    }
    return send(res, 200, gzip ? compressedStyles : stylesheet, 'text/css; charset=utf-8');
  }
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
      return member && member.permissions.has(32n) ? 'ok' : 'denied';
    } catch (error) {
      const code = Number(error?.code ?? error?.rawError?.code);
      const status = Number(error?.status ?? error?.statusCode);
      const net = typeof error?.code === 'string' && /^(?:ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|UND_ERR_)/i.test(error.code);
      const transient =
        code === 429 || code === 20028 || code === 20029 || status === 429 || (status >= 500 && status <= 599) ||
        ['RateLimitError', 'AbortError', 'TimeoutError', 'FetchError'].includes(error?.name) || net ||
        /rate limit|timed out|timeout|network|fetch failed|unavailable/i.test(error?.message || '');
      return transient ? 'unavailable' : 'denied';
    }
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
    const chunks = [];
    let total = 0;
    for await (const chunk of req) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > 4096) throw new Error('Form is too large.');
      chunks.push(buf);
    }
    const body = Buffer.concat(chunks).toString('utf8');
    const values = new URLSearchParams(body);
    for (const key of values.keys()) if (values.getAll(key).length !== 1) throw new Error('Invalid form.');
    return values;
  }
  function data(route, page) {
    const guild = settings.guildId;
    if (route === '/shop') return { items: engagement.shop(db, guild) };
    if (route === '/giveaways') return { style: engagement.giveawaySettings(db, guild) };
    if (route === '/settings') return { xp: engagement.settings(db, guild) };
    const ledger = route === '/activity';
    const activity = db.prepare(`SELECT created_at,user_id,action,result FROM engagement_receipts
      WHERE guild_id=? ORDER BY created_at DESC,interaction_id DESC LIMIT ? OFFSET ?`)
      .all(guild, ledger ? 51 : 10, ledger ? (page - 1) * 50 : 0);
    if (ledger) return { activity: activity.slice(0, 50), more: activity.length > 50 && page < 10_000 };
    const since = now() - 86_400_000;
    const totals = db.prepare(`SELECT COUNT(*) AS members, COALESCE(SUM(opted_in),0) AS opted_in,
      COALESCE(SUM(xp),0) AS xp, COALESCE(SUM(points),0) AS points, COALESCE(SUM(coins),0) AS coins,
      COALESCE(SUM(daily_at >= ?),0) AS daily, COALESCE(SUM(work_at >= ?),0) AS work
      FROM engagement_members WHERE guild_id=?`).get(since, since, guild);
    return { totals, xp: engagement.settings(db, guild), activity };
  }
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'");
    res.setHeader('Strict-Transport-Security', 'max-age=31536000');
    const fail = (status, message, back) => send(res, status, render({ error: message, back }));
    try {
      if (req.headers.host !== settings.authority) return fail(400, 'Invalid request host.');
      if (!req.url.startsWith('/') || req.url.startsWith('//')) return fail(400, 'Invalid request.');
      const url = new URL(req.url, settings.origin);
      if (!['GET', 'POST'].includes(req.method)) { res.setHeader('Allow', 'GET, POST'); return fail(405, 'Method not allowed.'); }
      prune();
      if (req.method === 'GET' && url.pathname === '/assets/dashboard.css') return sendStyles(req, res, url);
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
        if (!/^\d{17,20}$/.test(user.id)) return fail(403, 'Manage Server permission is required in the configured server.');
        const access = await manager(user.id);
        if (access === 'unavailable') return fail(503, 'Discord could not verify your permissions right now. Try signing in again shortly.');
        if (access !== 'ok') return fail(403, 'Manage Server permission is required in the configured server.');
        if (sessions.size >= 500) return fail(503, 'Sign-in capacity reached. Try again later.');
        if (browser[SESSION_COOKIE]) sessions.delete(hash(browser[SESSION_COOKIE]));
        const sessionId = token();
        sessions.set(hash(sessionId), { userId: user.id, csrf: token(), expires: now() + SESSION_LIFETIME });
        res.setHeader('Set-Cookie', [cookie(LOGIN_COOKIE, '', 0), cookie(SESSION_COOKIE, sessionId, SESSION_LIFETIME / 1000)]);
        return redirect(res, '/');
      }
      const session = sessions.get(hash(browser[SESSION_COOKIE] || ''));
      if (!session) {
        if (req.method !== 'GET') return fail(401, 'Your session expired. Sign in again before saving changes.');
        return send(res, 200, render({ signedOut: true }));
      }
      function screen(route, page = 1, fields = {}, statusCode = null) {
        const model = data(route, page);
        const edit = url.searchParams.get('edit');
        if (route === '/shop') {
          if (fields.draft) {
            const draftId = fields.draft.get('id');
            if (draftId) model.edit = model.items.find(item => item.item_id === draftId) || null;
          } else if (edit) {
            model.edit = model.items.find(item => item.item_id === edit);
            if (!model.edit) return fail(404, 'This item is no longer in the shop. Return to the shop to choose another.', '/shop');
          }
        }
        // A query string alone cannot confirm that a change was saved.
        if (url.searchParams.get('saved') === '1' && session.notice?.route === route && !fields.feedback) {
          model.notice = session.notice.message;
          delete session.notice;
        }
        const status = statusCode ?? (fields.feedback ? 400 : 200);
        return send(res, status, render({
          ...model, ...fields, route, page, csrf: session.csrf, userId: session.userId,
        }));
      }
      const access = await manager(session.userId);
      if (access === 'denied') {
        sessions.delete(hash(browser[SESSION_COOKIE]));
        res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
        return fail(403, 'Manage Server permission is required in the configured server.');
      }
      if (access === 'unavailable') {
        if (req.method === 'POST') {
          if (req.headers.origin !== settings.origin) return fail(403, 'Invalid request origin.');
          let values;
          try { values = await form(req); } catch { return fail(503, 'Could not verify your permissions right now. Reload the page and try again.', '/'); }
          if (!equal(values.get('csrf'), session.csrf)) return fail(403, 'Invalid form token. Reload the page and try again.');
          if (url.pathname === '/logout') {
            sessions.delete(hash(browser[SESSION_COOKIE]));
            res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
            return redirect(res, '/');
          }
          const route = url.pathname.startsWith('/shop/') ? '/shop'
            : url.pathname === '/giveaways/style' ? '/giveaways'
              : url.pathname === '/settings/xp' ? '/settings' : null;
          if (route) {
            return screen(route, 1, {
              feedback: 'Discord could not verify your permissions right now. Your draft was kept — try again shortly.',
              draft: url.pathname === '/shop/remove' ? null : values,
            }, 503);
          }
        }
        const back = ['/', '/settings', '/activity', '/shop', '/giveaways'].includes(url.pathname) ? url.pathname : '/';
        return fail(503, 'Discord could not verify your permissions right now. Your session was kept — try again shortly.', back);
      }
      function saved(route, message) {
        session.notice = { route, message };
        return redirect(res, `${route}?saved=1`);
      }
      if (req.method === 'POST') {
        if (req.headers.origin !== settings.origin) return fail(403, 'Invalid request origin.');
        let values;
        try { values = await form(req); } catch { return fail(400, 'This form could not be read. Reopen the page and try again.'); }
        if (!equal(values.get('csrf'), session.csrf)) return fail(403, 'Invalid form token. Reload the page and try again.');
        if (url.pathname === '/logout') {
          sessions.delete(hash(browser[SESSION_COOKIE]));
          res.setHeader('Set-Cookie', cookie(SESSION_COOKIE, '', 0));
          return redirect(res, '/');
        }
        if (['/shop/save', '/shop/remove', '/giveaways/style'].includes(url.pathname)) {
          const guild = settings.guildId;
          const route = url.pathname.startsWith('/shop/') ? '/shop' : '/giveaways';
          try {
            engagement.once(db, guild, 'dashboard:' + token(), session.userId, 'dashboard:' + url.pathname.slice(1), now(), () => {
              if (route === '/giveaways') return engagement.configureGiveaways(db, guild, {
                color: values.get('color') || 'none', label: values.get('label') || '', emoji: values.get('emoji') || 'none',
              });
              const key = values.get('id') || '';
              if (!/^[a-z0-9_-]{1,24}$/.test(key)) throw new engagement.InputError('Use 1–24 lowercase letters, digits, underscores or hyphens for the item ID.');
              if (url.pathname === '/shop/remove') {
                if (!engagement.shop(db, guild).some(item => item.item_id === key)) {
                  throw new engagement.InputError('This item is no longer in the shop. Check the current list.');
                }
                return engagement.removeItem(db, guild, key);
              }
              const rawPrice = values.get('price') || '';
              if (!/^\d{1,10}$/.test(rawPrice)) throw new engagement.InputError('Enter a whole coin price from 1 to 1,000,000,000.');
              return engagement.stock(db, guild, key, values.get('name'), Number(rawPrice));
            });
          } catch (error) {
            if (error instanceof engagement.InputError) {
              return screen(route, 1, { feedback: error.message, draft: url.pathname === '/shop/remove' ? null : values });
            }
            throw error;
          }
          if (route === '/giveaways') return saved(route, 'Appearance saved for new giveaways.');
          return saved(route, `${url.pathname === '/shop/remove' ? 'Removed' : 'Saved'} item ${values.get('id')}.`);
        }
        if (url.pathname !== '/settings/xp') return fail(404, 'Page not found.');
        const amount = Number(values.get('amount'));
        const cooldown = Number(values.get('cooldown')) * 1000;
        const enabled = values.get('enabled');
        if (!['on', null].includes(enabled) || !/^\d{1,3}$/.test(values.get('amount') || '') || !/^\d{1,4}$/.test(values.get('cooldown') || '')) {
          return screen('/settings', 1, { feedback: 'Enter 1–100 XP and a cooldown of 15–3,600 seconds in whole numbers.', draft: values });
        }
        try {
          engagement.once(db, settings.guildId, `dashboard:${token()}`, session.userId, 'dashboard:xp-settings', now(),
            () => engagement.configureXP(db, settings.guildId, enabled === 'on', amount, cooldown));
        } catch (error) {
          if (error instanceof engagement.InputError) return screen('/settings', 1, { feedback: error.message, draft: values });
          throw error;
        }
        return saved('/settings', enabled === 'on' ? 'XP settings saved. Message XP is on.' : 'XP settings saved. Message XP is off.');
      }
      if (!['/', '/settings', '/activity', '/shop', '/giveaways'].includes(url.pathname)) return fail(404, 'Page not found.');
      const rawPage = url.searchParams.get('page');
      if (rawPage !== null && !/^\d{1,5}$/.test(rawPage)) return fail(400, 'Invalid activity page.');
      const page = rawPage === null ? 1 : Number(rawPage);
      if (!Number.isSafeInteger(page) || page < 1 || page > 10_000) return fail(400, 'Invalid activity page.');
      return screen(url.pathname, page);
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

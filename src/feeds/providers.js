const { createHash } = require('node:crypto');

const rules = {
  youtube: /^UC[\w-]{22}$/,
  reddit: /^[\w]{2,21}$/,
  bluesky: /^[\w.-]{3,253}$/,
  steam: /^\d{1,12}$/,
  twitch: /^\w{2,25}$/,
  kick: /^[\w-]{2,40}$/,
  x: /^\d{1,20}$/,
  rss: /^[\w-]{1,64}$/,
  podcast: /^[\w-]{1,64}$/,
  instagram: /^\w{1,32}$/,
  tiktok: /^\w{1,32}$/,
};

const sourceHints = {
  youtube: 'Use the 24-character channel ID beginning with UC. A channel handle will not work.',
  reddit: 'Use the subreddit name without r/ (2–21 letters, numbers or underscores).',
  bluesky: 'Use the account handle without @, such as name.bsky.social.',
  steam: 'Enter the numeric Steam app ID, up to 12 digits.',
  twitch: 'Enter the Twitch login without @ or a URL (2–25 letters, numbers or underscores).',
  kick: 'Use the Kick channel slug, up to 40 characters.',
  x: 'Use the numeric X user ID, up to 20 digits.',
  instagram: 'Use the configured Instagram account alias, up to 32 letters, numbers or underscores.',
  tiktok: 'Use the configured TikTok account alias, up to 32 letters, numbers or underscores.',
  rss: 'Use the configured RSS alias from integrations.rss. Do not paste a URL.',
  podcast: 'Use the configured podcast alias from integrations.rss. Do not paste a URL.',
};

function validate(kind, account, config) {
  if (!Object.hasOwn(rules, kind)) throw new Error('Choose a provider from the feed list.');
  if (typeof account !== 'string' || !rules[kind].test(account)) throw new Error(sourceHints[kind]);
  if (kind === 'rss' || kind === 'podcast') {
    const feeds = config.integrations?.rss || {};
    if (!Object.hasOwn(feeds, account))
      throw new Error('Configure the feed alias in integrations.rss first.');
    let url;
    try { url = new URL(feeds[account]); } catch { throw new Error('Check the HTTPS URL configured for this feed alias.'); }
    if (url.protocol !== 'https:' || url.username || url.password)
      throw new Error('Feed aliases require an HTTPS URL.');
  }
}

function xmlEntries(xml) {
  const { SaxesParser } = require('saxes');
  const parser = new SaxesParser();
  const entries = [];
  const stack = [];
  let item;
  let depth;
  parser.on('doctype', () => {
    throw new Error('Unsupported XML document type.');
  });
  parser.on('opentag', (tag) => {
    const name = tag.name.split(':').at(-1);
    stack.push({ name, text: '' });
    if (!item && (name === 'item' || name === 'entry')) {
      item = {};
      depth = stack.length;
    }
    if (
      item &&
      stack.length === depth + 1 &&
      name === 'link' &&
      tag.attributes.href &&
      (!tag.attributes.rel || tag.attributes.rel === 'alternate')
    )
      item.url = tag.attributes.href;
  });
  const text = (value) => {
    if (item) stack.at(-1).text += value;
  };
  parser.on('text', text);
  parser.on('cdata', text);
  parser.on('closetag', () => {
    const { name, text } = stack.pop();
    if (!item) return;
    if (stack.length === depth) {
      if (name === 'title') item.title = text.trim();
      if (['summary', 'description'].includes(name) && text.trim() && !item.summary)
        item.summary = text.trim().slice(0, 1200);
      if (['published', 'pubDate', 'updated'].includes(name) && (name !== 'updated' || item.published == null)) {
        const date = text.trim();
        if (date.length <= 80 && /(?:Z|GMT|UTC|[+-]\d{2}:?\d{2})$/i.test(date)) {
          const time = Date.parse(date);
          if (Number.isFinite(time) && time >= 0) item.published = time;
        }
      }
      if (['guid', 'id'].includes(name)) item.id = text.trim();
      if (name === 'link' && text.trim()) item.url = text.trim();
    } else if (stack.length === depth - 1) {
      item.id ||= item.url;
      if (item.id && item.url) entries.push(item);
      item = null;
    } else if (stack.length > depth) stack.at(-1).text += text;
  });
  parser.write(xml).close();
  return entries;
}

// Always revalidate; a cached body must never hide a provider error or a new post.
// Each reader owns its cache, including authenticated representations.
function responseCache() {
  return { responses: new Map(), bytes: 0 };
}
function forget(cache, key) {
  const previous = cache.responses.get(key);
  if (previous) cache.bytes -= previous.bytes;
  cache.responses.delete(key);
}
async function request(url, opts = {}, fetchImpl = fetch, cache, xml = false) {
  const headers = new Headers(opts.headers);
  const cacheable = cache && (!opts.method || opts.method.toUpperCase() === 'GET') && !opts.body;
  // Key authenticated variants without retaining the literal request headers.
  const key = cacheable ? createHash('sha256')
    .update(JSON.stringify([url, [...headers].sort(), xml])).digest('base64url') : null;
  const previous = key && cache.responses.get(key);
  if (previous?.etag) headers.set('If-None-Match', previous.etag);
  if (previous?.modified) headers.set('If-Modified-Since', previous.modified);
  const res = await fetchImpl(url, { ...opts, ...(cacheable ? { headers } : {}), signal: AbortSignal.timeout(8000), redirect: 'error' });
  const reusable = !/\bno-store\b/i.test(res.headers?.get('cache-control') || '') && res.headers?.get('vary')?.trim() !== '*';
  if (res.status === 304 && previous) {
    if (!reusable) forget(cache, key);
    return xml ? JSON.parse(previous.text) : previous.text;
  }
  if (!res.ok) throw new Error(`Provider HTTP ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > 2097152) throw new Error('Feed exceeds 2 MiB.');
    chunks.push(chunk);
  }
  if (cacheable) forget(cache, key);
  const text = Buffer.concat(chunks, size).toString('utf8');
  const value = xml ? xmlEntries(text) : text;
  if (cacheable) {
    const etag = res.headers?.get('etag');
    const modified = res.headers?.get('last-modified');
    if (reusable && (etag || modified) && (etag?.length || 0) <= 4096 && (modified?.length || 0) <= 4096) {
      // Keep normalized posts instead of parsing an unchanged XML document
      // every poll. Charge at least the original size against the cache.
      const saved = xml ? JSON.stringify(value) : text;
      const bytes = Math.max(size, saved.length * 2);
      if (bytes <= 16 * 1024 * 1024) {
        while (cache.responses.size >= 128 || cache.bytes + bytes > 16 * 1024 * 1024)
          forget(cache, cache.responses.keys().next().value);
        cache.responses.set(key, { text: saved, bytes, etag, modified });
        cache.bytes += bytes;
      }
    }
  }
  return value;
}
const tokens = new Map();
async function entries(kind, account, config, env = process.env, fetchImpl = fetch, cache) {
  validate(kind, account, config);
  const read = (url, opts) => request(url, opts, fetchImpl, cache);
  const json = async (url, opts) => JSON.parse(await read(url, opts));
  const auth = (name) => {
    if (!env[name]) throw new Error(`Configure ${name}.`);
    return env[name];
  };
  const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
  const result = (id, title, url) => ({ id: String(id), title, url });
  if (kind === 'rss' || kind === 'podcast') return request(config.integrations.rss[account], {}, fetchImpl, cache, true);
  if (kind === 'youtube')
    return request(`https://www.youtube.com/feeds/videos.xml?channel_id=${account}`, {}, fetchImpl, cache, true);
  if (kind === 'steam') {
    const data = await json(
      `https://api.steampowered.com/ISteamNews/GetNewsForApp/v2/?appid=${account}&count=20&maxlength=1`,
    );
    return data.appnews.newsitems.map((p) => result(p.gid, p.title, p.url));
  }
  if (kind === 'bluesky') {
    const data = await json(
      `https://public.api.bsky.app/xrpc/app.bsky.feed.getAuthorFeed?actor=${account}&filter=posts_no_replies&limit=30`,
    );
    return data.feed
      .filter((p) => !p.reason)
      .map(({ post }) =>
        result(
          post.uri,
          post.record.text,
          `https://bsky.app/profile/${post.author.handle}/post/${post.uri.split('/').at(-1)}`,
        ),
      );
  }
  if (kind === 'reddit') {
    const opts = bearer(auth('REDDIT_ACCESS_TOKEN'));
    opts.headers['User-Agent'] = 'Zetacord/3 Community feed';
    const data = await json(`https://oauth.reddit.com/r/${account}/new?limit=25`, opts);
    return data.data.children.map(({ data: p }) =>
      result(p.name, p.title, 'https://www.reddit.com' + p.permalink),
    );
  }
  if (kind === 'x') {
    const data = await json(
      `https://api.x.com/2/users/${account}/tweets?max_results=10&exclude=retweets,replies`,
      bearer(auth('X_BEARER_TOKEN')),
    );
    if (data.errors?.length) throw new Error('X timeline unavailable.');
    return (data.data || []).map((p) => result(p.id, p.text, `https://x.com/i/web/status/${p.id}`));
  }
  if (kind === 'instagram') {
    const version = env.INSTAGRAM_GRAPH_VERSION;
    if (!/^v\d+\.\d+$/.test(version || '')) throw new Error('Configure INSTAGRAM_GRAPH_VERSION.');
    const data = await json(
      `https://graph.instagram.com/${version}/me/media?fields=id,caption,permalink&limit=20`,
      bearer(auth('INSTAGRAM_TOKEN_' + account.toUpperCase())),
    );
    return data.data.map((p) => result(p.id, p.caption || 'Instagram post', p.permalink));
  }
  if (kind === 'tiktok') {
    const opts = bearer(auth('TIKTOK_TOKEN_' + account.toUpperCase()));
    const data = await json('https://open.tiktokapis.com/v2/video/list/?fields=id,title,share_url', {
      method: 'POST',
      headers: { ...opts.headers, 'Content-Type': 'application/json' },
      body: JSON.stringify({ max_count: 20 }),
    });
    if (data.error?.code !== 'ok') throw new Error('TikTok account unavailable.');
    return data.data.videos.map((p) => result(p.id, p.title, p.share_url));
  }
  const twitch = kind === 'twitch';
  const key = kind.toUpperCase();
  const id = auth(key + '_CLIENT_ID');
  const cacheKey = key + ':' + id;
  let token = tokens.get(cacheKey);
  if (!token || token.expiry <= Date.now()) {
    const body = new URLSearchParams({
      client_id: id,
      client_secret: auth(key + '_CLIENT_SECRET'),
      grant_type: 'client_credentials',
    });
    const grant = await json(
      twitch ? 'https://id.twitch.tv/oauth2/token' : 'https://id.kick.com/oauth/token',
      { method: 'POST', body },
    );
    token = { value: grant.access_token, expiry: Date.now() + (grant.expires_in - 60) * 1000 };
    tokens.set(cacheKey, token);
  }
  const opts = bearer(token.value);
  if (twitch) {
    opts.headers['Client-Id'] = id;
    const data = await json(`https://api.twitch.tv/helix/streams?user_login=${account}`, opts);
    return data.data.map((p) => result(p.id, p.title, 'https://www.twitch.tv/' + account));
  }
  const data = await json(`https://api.kick.com/public/v1/channels?slug=${account}`, opts);
  return data.data
    .filter(
      (p) =>
        p.stream?.is_live ||
        (p.stream?.is_live === undefined &&
          p.stream?.start_time &&
          p.stream.start_time !== '0001-01-01T00:00:00Z'),
    )
    .map((p) => result(p.stream.start_time, p.stream_title, 'https://kick.com/' + p.slug));
}
function createReader() {
  const cache = responseCache();
  return (kind, account, config, env = process.env, fetchImpl = fetch) =>
    entries(kind, account, config, env, fetchImpl, cache);
}
module.exports = { entries, createReader, validate, xmlEntries, request, kinds: Object.keys(rules) };

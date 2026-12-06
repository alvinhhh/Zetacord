const { SaxesParser } = require('saxes');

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

function validate(kind, account, config) {
  if (!Object.hasOwn(rules, kind) || !rules[kind].test(account))
    throw new Error('Invalid source ID or alias.');
  if (kind === 'rss' || kind === 'podcast') {
    const feeds = config.integrations?.rss || {};
    if (!Object.hasOwn(feeds, account))
      throw new Error('Configure the feed alias in integrations.rss first.');
    const url = new URL(feeds[account]);
    if (url.protocol !== 'https:' || url.username || url.password)
      throw new Error('Feed aliases require an HTTPS URL.');
  }
}

function xmlEntries(xml) {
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

async function request(url, opts = {}, fetchImpl = fetch) {
  const res = await fetchImpl(url, { ...opts, signal: AbortSignal.timeout(8000), redirect: 'error' });
  if (!res.ok) throw new Error(`Provider HTTP ${res.status}`);
  const chunks = [];
  let size = 0;
  for await (const chunk of res.body) {
    size += chunk.byteLength;
    if (size > 2097152) throw new Error('Feed exceeds 2 MiB.');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}
const tokens = new Map();
async function entries(kind, account, config, env = process.env, fetchImpl = fetch) {
  validate(kind, account, config);
  const read = (url, opts) => request(url, opts, fetchImpl);
  const json = async (url, opts) => JSON.parse(await read(url, opts));
  const auth = (name) => {
    if (!env[name]) throw new Error(`Configure ${name}.`);
    return env[name];
  };
  const bearer = (token) => ({ headers: { Authorization: `Bearer ${token}` } });
  const result = (id, title, url) => ({ id: String(id), title, url });
  if (kind === 'rss' || kind === 'podcast') return xmlEntries(await read(config.integrations.rss[account]));
  if (kind === 'youtube')
    return xmlEntries(await read(`https://www.youtube.com/feeds/videos.xml?channel_id=${account}`));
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
module.exports = { entries, validate, xmlEntries, request, kinds: Object.keys(rules) };

const { statement } = require('../sql');
const { randomInt } = require('node:crypto');
const { sample: sampleGiveaway } = require('./giveaway-sampling');

const MAX = 1_000_000_000;
const DAY = 86_400_000;
const CLAIMS = Object.freeze({
  daily: Object.freeze({ cooldown: DAY, min: 100, max: 100 }),
  work: Object.freeze({ cooldown: 3600000, min: 20, max: 50 }),
});
class InputError extends Error {}
function requireValue(ok, message) { if (!ok) throw new InputError(message); }
function integer(value, min, max) { return Number.isSafeInteger(value) && value >= min && value <= max; }
function level(xp) { return Math.floor(Math.sqrt(xp / 100)); }
function progress({ xp, level, next }) {
  const floor = 100 * level ** 2;
  const goal = Math.min(MAX, next);
  const fraction = Math.max(0, Math.min(1, (xp - floor) / (goal - floor)));
  const percent = Math.floor(100 * (xp - floor) / (goal - floor));
  return { goal, remaining: goal - xp, fraction, percent, toCap: next > MAX };
}

function init(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engagement_settings (
      guild_id TEXT PRIMARY KEY, xp_enabled INTEGER NOT NULL DEFAULT 0,
      xp_amount INTEGER NOT NULL DEFAULT 15, xp_cooldown INTEGER NOT NULL DEFAULT 60000
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_members (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, opted_in INTEGER NOT NULL DEFAULT 0,
      xp INTEGER NOT NULL DEFAULT 0 CHECK(xp BETWEEN 0 AND ${MAX}),
      last_xp INTEGER, points INTEGER NOT NULL DEFAULT 0 CHECK(points BETWEEN 0 AND ${MAX}),
      coins INTEGER NOT NULL DEFAULT 0 CHECK(coins BETWEEN 0 AND ${MAX}), daily_at INTEGER, work_at INTEGER,
      PRIMARY KEY(guild_id, user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_rewards (
      guild_id TEXT NOT NULL, level INTEGER NOT NULL, role_id TEXT NOT NULL,
      PRIMARY KEY(guild_id, level)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_xp_rules (
      guild_id TEXT NOT NULL, kind TEXT NOT NULL, target_id TEXT NOT NULL,
      excluded INTEGER NOT NULL DEFAULT 0, multiplier INTEGER NOT NULL DEFAULT 100,
      PRIMARY KEY(guild_id,kind,target_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_voice_settings (
      guild_id TEXT PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, amount INTEGER NOT NULL DEFAULT 15
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_voice_sessions (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, channel_id TEXT NOT NULL,
      observed_at INTEGER NOT NULL, pending_ms INTEGER NOT NULL DEFAULT 0, amount INTEGER NOT NULL,
      PRIMARY KEY(guild_id,user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_receipts (
      guild_id TEXT NOT NULL, interaction_id TEXT NOT NULL, action TEXT NOT NULL,
      user_id TEXT NOT NULL, result TEXT NOT NULL, created_at INTEGER NOT NULL,
      PRIMARY KEY(guild_id, interaction_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_shop (
      guild_id TEXT NOT NULL, item_id TEXT NOT NULL, name TEXT NOT NULL,
      price INTEGER NOT NULL CHECK(price BETWEEN 1 AND ${MAX}), active INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(guild_id, item_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_inventory (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, item_id TEXT NOT NULL, name TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK(quantity BETWEEN 1 AND 1000000),
      PRIMARY KEY(guild_id, user_id, item_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_giveaways (
      guild_id TEXT NOT NULL, giveaway_id TEXT NOT NULL, channel_id TEXT NOT NULL, message_id TEXT NOT NULL,
      prize TEXT NOT NULL, ends_at INTEGER NOT NULL, winner_count INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open', round INTEGER NOT NULL DEFAULT 0,
      winners TEXT NOT NULL DEFAULT '[]', history TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1, displayed_version INTEGER NOT NULL DEFAULT 0,
      delivery_at INTEGER NOT NULL DEFAULT 0, delivery_attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id, giveaway_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_entries (
      guild_id TEXT NOT NULL, giveaway_id TEXT NOT NULL, user_id TEXT NOT NULL, entered_at INTEGER NOT NULL,
      PRIMARY KEY(guild_id, giveaway_id, user_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_giveaway_options (
      guild_id TEXT NOT NULL, giveaway_id TEXT NOT NULL,
      required_role_id TEXT, remaining_ms INTEGER,
      PRIMARY KEY(guild_id, giveaway_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_giveaway_settings (
      guild_id TEXT PRIMARY KEY, color INTEGER, button_label TEXT NOT NULL DEFAULT 'Enter giveaway', button_emoji TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_giveaway_styles (
      guild_id TEXT NOT NULL, giveaway_id TEXT NOT NULL, color INTEGER,
      button_label TEXT NOT NULL DEFAULT 'Enter giveaway', button_emoji TEXT,
      PRIMARY KEY(guild_id, giveaway_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_giveaway_weights (
      guild_id TEXT NOT NULL, giveaway_id TEXT NOT NULL, role_id TEXT NOT NULL,
      weight INTEGER NOT NULL CHECK(weight BETWEEN 2 AND 100), PRIMARY KEY(guild_id,giveaway_id)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS engagement_giveaway_draw_jobs (
      guild_id TEXT NOT NULL, giveaway_id TEXT NOT NULL, kind TEXT NOT NULL,
      expected_round INTEGER NOT NULL, request_id TEXT NOT NULL,
      next_at INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY(guild_id,giveaway_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS engagement_open_due ON engagement_giveaways(guild_id,ends_at) WHERE status='open';
    CREATE INDEX IF NOT EXISTS engagement_pending_delivery ON engagement_giveaways(guild_id,delivery_at,ends_at)
      WHERE displayed_version<version;
    DROP INDEX IF EXISTS engagement_due;
    DROP INDEX IF EXISTS engagement_delivery;
    CREATE INDEX IF NOT EXISTS engagement_draw_due ON engagement_giveaway_draw_jobs(next_at);
    CREATE INDEX IF NOT EXISTS engagement_enrolled_rank ON engagement_members(guild_id, xp DESC, user_id) WHERE opted_in=1;
    CREATE INDEX IF NOT EXISTS engagement_scored_rank ON engagement_members(guild_id, points DESC, user_id) WHERE points>0;
    CREATE INDEX IF NOT EXISTS engagement_funded_rank ON engagement_members(guild_id, coins DESC, user_id) WHERE coins>0;
    DROP INDEX IF EXISTS engagement_xp_rank;
    DROP INDEX IF EXISTS engagement_points_rank;
    DROP INDEX IF EXISTS engagement_coins_rank;
  `);
}

// Callbacks are synchronous. No Discord request runs inside a database transaction.
function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try { const value = fn(); db.exec('COMMIT'); return value; }
  catch (error) { db.exec('ROLLBACK'); throw error; }
}
function once(db, guild, interaction, user, action, now, fn) {
  return transaction(db, () => {
    const previous = db.prepare('SELECT * FROM engagement_receipts WHERE guild_id=? AND interaction_id=?').get(guild, interaction);
    if (previous) {
      requireValue(previous.user_id === user && previous.action === action, 'This interaction has already been used.');
      return JSON.parse(previous.result);
    }
    const result = fn();
    db.prepare('INSERT INTO engagement_receipts VALUES (?,?,?,?,?,?)').run(guild, interaction, action, user, JSON.stringify(result), now);
    return result;
  });
}
function ensureMember(db, guild, user) {
  db.prepare('INSERT OR IGNORE INTO engagement_members(guild_id,user_id) VALUES (?,?)').run(guild, user);
}
function member(db, guild, user) {
  return statement(db, 'SELECT * FROM engagement_members WHERE guild_id=? AND user_id=?').get(guild, user) ||
    { guild_id: guild, user_id: user, opted_in: 0, xp: 0, points: 0, coins: 0, daily_at: null, work_at: null };
}
function settings(db, guild) {
  return statement(db, 'SELECT * FROM engagement_settings WHERE guild_id=?').get(guild) ||
    { xp_enabled: 0, xp_amount: 15, xp_cooldown: 60000 };
}
function configureXP(db, guild, enabled, amount = 15, cooldown = 60000) {
  requireValue(typeof enabled === 'boolean', 'Choose whether to enable message XP.');
  requireValue(integer(amount, 1, 100), 'Enter 1–100 XP per eligible message.');
  requireValue(integer(cooldown, 15000, 3600000), 'Set the message cooldown to 15–3,600 seconds.');
  db.prepare(`INSERT INTO engagement_settings VALUES (?,?,?,?) ON CONFLICT(guild_id) DO UPDATE SET
    xp_enabled=excluded.xp_enabled,xp_amount=excluded.xp_amount,xp_cooldown=excluded.xp_cooldown`).run(guild, Number(enabled), amount, cooldown);
  return { enabled, amount, cooldown };
}
function optIn(db, guild, user, enabled) {
  ensureMember(db, guild, user);
  // Preserve the cooldown and earned XP when someone leaves and rejoins.
  db.prepare('UPDATE engagement_members SET opted_in=? WHERE guild_id=? AND user_id=?').run(Number(enabled), guild, user);
  db.prepare('DELETE FROM engagement_voice_sessions WHERE guild_id=? AND user_id=?').run(guild, user);
  return { enabled };
}
function xpRules(db, guild) {
  return statement(db, 'SELECT kind,target_id,excluded,multiplier FROM engagement_xp_rules WHERE guild_id=? ORDER BY kind,target_id').all(guild);
}
function configureXPRule(db, guild, kind, targetId, changes) {
  requireValue(['role', 'channel'].includes(kind) && typeof targetId === 'string' && /^[\w-]{1,24}$/.test(targetId), 'Choose a server role or channel.');
  requireValue(changes && Object.keys(changes).length > 0 && Object.keys(changes).every(key => ['excluded', 'factor'].includes(key)), 'Choose an exclusion or multiplier.');
  requireValue(changes.excluded === undefined || typeof changes.excluded === 'boolean', 'Choose whether to exclude the role or channel.');
  requireValue(changes.factor === undefined || (typeof changes.factor === 'number' && Number.isFinite(changes.factor) &&
    changes.factor >= 0.1 && changes.factor <= 10 && Math.abs(changes.factor * 100 - Math.round(changes.factor * 100)) < 1e-7), 'Use a multiplier from 0.1 to 10 with at most two decimal places.');
  const previous = db.prepare('SELECT excluded,multiplier FROM engagement_xp_rules WHERE guild_id=? AND kind=? AND target_id=?').get(guild, kind, targetId);
  requireValue(previous || xpRules(db, guild).length < 100, 'A server can have at most 100 XP rules.');
  const excluded = changes.excluded === undefined ? (previous?.excluded ?? 0) : Number(changes.excluded);
  const multiplier = changes.factor === undefined ? (previous?.multiplier ?? 100) : Math.round(changes.factor * 100);
  if (!excluded && multiplier === 100) db.prepare('DELETE FROM engagement_xp_rules WHERE guild_id=? AND kind=? AND target_id=?').run(guild, kind, targetId);
  else db.prepare(`INSERT INTO engagement_xp_rules VALUES (?,?,?,?,?) ON CONFLICT(guild_id,kind,target_id) DO UPDATE SET
    excluded=excluded.excluded,multiplier=excluded.multiplier`).run(guild, kind, targetId, excluded, multiplier);
  // Do not apply a new policy retrospectively to partial voice intervals.
  db.prepare('DELETE FROM engagement_voice_sessions WHERE guild_id=?').run(guild);
  return { kind, targetId, excluded: Boolean(excluded), factor: multiplier / 100 };
}
function xpPolicy(db, guild, facts = {}, rules = xpRules(db, guild)) {
  let role = 0, channel = 0;
  for (const rule of rules) {
    const isRole = rule.kind === 'role';
    if (isRole ? !Array.isArray(facts.roles) : !facts.channelId)
      return { eligible: false, multiplier: 10000 };
    const matches = isRole ? facts.roles.includes(rule.target_id)
      : rule.target_id === facts.channelId || rule.target_id === facts.parentId;
    if (!matches) continue;
    if (rule.excluded) return { eligible: false, multiplier: 10000 };
    if (rule.multiplier === 100) continue;
    if (isRole) role = Math.max(role, rule.multiplier);
    else channel = Math.max(channel, rule.multiplier);
  }
  return { eligible: true, multiplier: (role || 100) * (channel || 100) };
}
function adjustXP(db, guild, user, amount) {
  requireValue(integer(amount, -MAX, MAX) && amount !== 0, 'Enter a nonzero whole XP adjustment.');
  const current = member(db, guild, user);
  requireValue(current.opted_in, 'That member must enroll with /xp enroll before XP can be adjusted.');
  const xp = current.xp + amount;
  requireValue(integer(xp, 0, MAX), `XP must stay between 0 and ${MAX.toLocaleString('en-US')}.`);
  db.prepare('UPDATE engagement_members SET xp=? WHERE guild_id=? AND user_id=?').run(xp, guild, user);
  return { user, amount, xp, level: level(xp), previousLevel: level(current.xp) };
}
function voiceSettings(db, guild) {
  return statement(db, 'SELECT enabled,amount FROM engagement_voice_settings WHERE guild_id=?').get(guild) || { enabled: 0, amount: 15 };
}
function configureVoiceXP(db, guild, enabled, amount = 15) {
  requireValue(typeof enabled === 'boolean' && integer(amount, 1, 100), 'Use 1–100 voice XP per minute and an enabled setting.');
  db.prepare(`INSERT INTO engagement_voice_settings VALUES (?,?,?) ON CONFLICT(guild_id) DO UPDATE SET
    enabled=excluded.enabled,amount=excluded.amount`).run(guild, Number(enabled), amount);
  db.prepare('DELETE FROM engagement_voice_sessions WHERE guild_id=?').run(guild);
  return { enabled, amount };
}
function earnXP(db, guild, user, now, facts = {}) {
  return transaction(db, () => {
    const config = settings(db, guild);
    const current = member(db, guild, user);
    if (!config.xp_enabled || !current.opted_in || current.xp >= MAX ||
        (current.last_xp !== null && now - current.last_xp < config.xp_cooldown)) return null;
    const policy = xpPolicy(db, guild, facts);
    const amount = Math.floor(config.xp_amount * policy.multiplier / 10000);
    if (!policy.eligible || amount === 0) return null;
    const xp = Math.min(MAX, current.xp + amount);
    statement(db, 'UPDATE engagement_members SET xp=?,last_xp=? WHERE guild_id=? AND user_id=?').run(xp, now, guild, user);
    return { xp, level: level(xp), previousLevel: level(current.xp) };
  });
}
function leaders(db, guild, field) {
  requireValue(['xp', 'points', 'coins'].includes(field), 'Invalid leaderboard.');
  return db.prepare(`SELECT user_id,${field} AS value FROM engagement_members WHERE guild_id=?
    AND ${field}>0 ${field === 'xp' ? 'AND opted_in=1' : ''} ORDER BY ${field} DESC,user_id ASC LIMIT 10`).all(guild);
}
function rank(db, guild, user) {
  const current = member(db, guild, user);
  // Two disjoint index ranges avoid scanning every enrolled member to
  // rank a single player. Equal scores still use the exact user ID order.
  const position = current.opted_in ? statement(db, `SELECT 1 +
    (SELECT COUNT(*) FROM engagement_members WHERE guild_id=? AND opted_in=1 AND xp>?) +
    (SELECT COUNT(*) FROM engagement_members WHERE guild_id=? AND opted_in=1 AND xp=? AND user_id<?) AS n`)
    .get(guild, current.xp, guild, current.xp, user).n : null;
  return { ...current, level: level(current.xp), next: 100 * (level(current.xp) + 1) ** 2, position };
}
function rewards(db, guild) { return statement(db, 'SELECT level,role_id FROM engagement_rewards WHERE guild_id=? ORDER BY level').all(guild); }
function reward(db, guild, atLevel, roleId) {
  requireValue(integer(atLevel, 1, 3000), 'Choose a level from 1 to 3000.');
  if (!roleId) { db.prepare('DELETE FROM engagement_rewards WHERE guild_id=? AND level=?').run(guild, atLevel); return { level: atLevel }; }
  const rows = rewards(db, guild);
  requireValue(rows.some(row => row.level === atLevel) || rows.length < 20, 'A server can have at most 20 reward levels.');
  db.prepare(`INSERT INTO engagement_rewards VALUES (?,?,?) ON CONFLICT(guild_id,level) DO UPDATE SET role_id=excluded.role_id`).run(guild, atLevel, roleId);
  return { level: atLevel, roleId };
}
function adjustPoints(db, guild, user, amount) {
  requireValue(integer(amount, -MAX, MAX) && amount !== 0, 'Enter a nonzero whole number.');
  ensureMember(db, guild, user);
  const points = member(db, guild, user).points + amount;
  requireValue(integer(points, 0, MAX), `Points must stay between 0 and ${MAX.toLocaleString('en-US')}.`);
  db.prepare('UPDATE engagement_members SET points=? WHERE guild_id=? AND user_id=?').run(points, guild, user);
  return { user, points, amount };
}
function claim(db, guild, user, kind, now) {
  requireValue(kind === 'daily' || kind === 'work', 'Invalid earning action.');
  ensureMember(db, guild, user);
  const current = member(db, guild, user);
  const column = kind === 'daily' ? 'daily_at' : 'work_at';
  const { cooldown, min, max } = CLAIMS[kind];
  const availableAt = current[column] === null ? now : current[column] + cooldown;
  requireValue(now >= availableAt, `Available <t:${Math.ceil(availableAt / 1000)}:R>. Use \`/economy ${kind}\` then.`);
  const amount = min === max ? max : randomInt(min, max + 1);
  requireValue(current.coins + amount <= MAX, `This reward would exceed the balance limit. Leave room for ${max} coins before claiming.`);
  db.prepare(`UPDATE engagement_members SET coins=coins+?,${column}=? WHERE guild_id=? AND user_id=?`).run(amount, now, guild, user);
  return { amount, coins: current.coins + amount, availableAt: now + cooldown };
}
function pay(db, guild, user, recipient, amount) {
  requireValue(user !== recipient && integer(amount, 1, MAX), 'Choose another member and a positive whole amount.');
  ensureMember(db, guild, user); ensureMember(db, guild, recipient);
  const sender = member(db, guild, user); const receiver = member(db, guild, recipient);
  requireValue(sender.coins >= amount, `You do not have enough coins. You need ${(amount - sender.coins).toLocaleString('en-US')} more. Check \`/economy balance\`.`);
  requireValue(receiver.coins + amount <= MAX, 'The recipient balance is at the limit.');
  db.prepare('UPDATE engagement_members SET coins=coins-? WHERE guild_id=? AND user_id=?').run(amount, guild, user);
  db.prepare('UPDATE engagement_members SET coins=coins+? WHERE guild_id=? AND user_id=?').run(amount, guild, recipient);
  return { recipient, amount, coins: sender.coins - amount };
}
function shop(db, guild) { return db.prepare('SELECT item_id,name,price FROM engagement_shop WHERE guild_id=? AND active=1 ORDER BY item_id LIMIT 25').all(guild); }
function stock(db, guild, id, name, price) {
  requireValue(/^[a-z0-9_-]{1,24}$/.test(id), 'Use 1–24 lowercase letters, numbers, underscores or hyphens for the item ID.');
  requireValue(typeof name === 'string' && name.trim().length > 0 && name.length <= 60, 'Enter an item name of 1–60 characters.');
  requireValue(integer(price, 1, MAX), 'Set the item price to 1–1,000,000,000 whole coins.');
  const existing = db.prepare('SELECT active FROM engagement_shop WHERE guild_id=? AND item_id=?').get(guild, id);
  requireValue(existing?.active || shop(db, guild).length < 25, 'The shop can have at most 25 active items.');
  db.prepare(`INSERT INTO engagement_shop VALUES (?,?,?,?,1) ON CONFLICT(guild_id,item_id) DO UPDATE SET
    name=excluded.name,price=excluded.price,active=1`).run(guild, id, name.trim(), price);
  return { id, name: name.trim(), price };
}
function removeItem(db, guild, id) {
  db.prepare('UPDATE engagement_shop SET active=0 WHERE guild_id=? AND item_id=?').run(guild, id);
  return { id };
}
function buy(db, guild, user, id, quantity) {
  requireValue(integer(quantity, 1, 100), 'Choose a quantity from 1 to 100.');
  const item = db.prepare('SELECT * FROM engagement_shop WHERE guild_id=? AND item_id=? AND active=1').get(guild, id);
  requireValue(item, 'That shop item is unavailable. Check the item ID with `/economy shop`.');
  const cost = item.price * quantity;
  ensureMember(db, guild, user);
  const current = member(db, guild, user);
  requireValue(current.coins >= cost, `You do not have enough coins. This costs ${cost.toLocaleString('en-US')} coins and you have ${current.coins.toLocaleString('en-US')}.`);
  const previous = db.prepare('SELECT quantity FROM engagement_inventory WHERE guild_id=? AND user_id=? AND item_id=?').get(guild, user, id)?.quantity || 0;
  requireValue(previous + quantity <= 1000000, 'Your inventory quantity is at the limit.');
  db.prepare('UPDATE engagement_members SET coins=coins-? WHERE guild_id=? AND user_id=?').run(cost, guild, user);
  db.prepare(`INSERT INTO engagement_inventory VALUES (?,?,?,?,?) ON CONFLICT(guild_id,user_id,item_id) DO UPDATE SET
    name=excluded.name,quantity=quantity+excluded.quantity`).run(guild, user, id, item.name, quantity);
  return { id, name: item.name, quantity, cost, coins: current.coins - cost };
}
function inventory(db, guild, user, page = 1) {
  requireValue(integer(page, 1, 10000), 'Invalid page.');
  return db.prepare('SELECT item_id,name,quantity FROM engagement_inventory WHERE guild_id=? AND user_id=? ORDER BY item_id LIMIT 10 OFFSET ?').all(guild, user, (page - 1) * 10);
}
function giveaway(db, guild, id) {
  return db.prepare('SELECT * FROM engagement_giveaways WHERE guild_id=? AND giveaway_id=?').get(guild, id);
}
function giveawayOptions(db, guild, id) {
  return db.prepare('SELECT required_role_id,remaining_ms FROM engagement_giveaway_options WHERE guild_id=? AND giveaway_id=?').get(guild, id) ||
    { required_role_id: null, remaining_ms: null };
}
function giveawayWeight(db, guild, id) {
  return db.prepare('SELECT role_id,weight FROM engagement_giveaway_weights WHERE guild_id=? AND giveaway_id=?').get(guild, id) || null;
}
const defaultGiveawayStyle = () => ({ color: null, button_label: 'Enter giveaway', button_emoji: null });
function giveawaySettings(db, guild) {
  const row = db.prepare('SELECT color,button_label,button_emoji FROM engagement_giveaway_settings WHERE guild_id=?').get(guild);
  return row ? { ...row } : defaultGiveawayStyle();
}
function giveawayStyle(db, guild, id) {
  const row = db.prepare('SELECT color,button_label,button_emoji FROM engagement_giveaway_styles WHERE guild_id=? AND giveaway_id=?').get(guild, id);
  return row ? { ...row } : defaultGiveawayStyle();
}
function configureGiveaways(db, guild, changes) {
  requireValue(changes && Object.keys(changes).length > 0 && Object.keys(changes).every(key => ['color', 'label', 'emoji', 'reset'].includes(key)), 'Choose a giveaway setting to change.');
  if (changes.reset) {
    requireValue(Object.keys(changes).length === 1, 'Use reset by itself.');
    db.prepare('DELETE FROM engagement_giveaway_settings WHERE guild_id=?').run(guild);
    return defaultGiveawayStyle();
  }
  const current = giveawaySettings(db, guild);
  if (changes.color !== undefined) {
    requireValue(typeof changes.color === 'string' && /^(?:#?[0-9a-f]{6}|none)$/i.test(changes.color), 'Use a six-digit hex color, or none.');
    current.color = changes.color.toLowerCase() === 'none' ? null : parseInt(changes.color.replace(/^#/, ''), 16);
  }
  if (changes.label !== undefined) {
    requireValue(typeof changes.label === 'string' && changes.label.trim().length > 0 && changes.label.length <= 80 && !/[\r\n\p{Cc}]/u.test(changes.label), 'Use a button label of 1–80 characters on one line.');
    current.button_label = changes.label.trim();
  }
  if (changes.emoji !== undefined) {
    const emoji = changes.emoji;
    requireValue(typeof emoji === 'string' && (emoji === 'none' || (emoji.length <= 32 &&
      [...new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(emoji)].length === 1 &&
      /\p{Extended_Pictographic}|\p{Regional_Indicator}|[0-9#*]\uFE0F?\u20E3/u.test(emoji))), 'Use one Unicode emoji, or none.');
    current.button_emoji = emoji === 'none' ? null : emoji;
  }
  db.prepare(`INSERT INTO engagement_giveaway_settings VALUES (?,?,?,?) ON CONFLICT(guild_id) DO UPDATE SET
    color=excluded.color,button_label=excluded.button_label,button_emoji=excluded.button_emoji`)
    .run(guild, current.color, current.button_label, current.button_emoji);
  return current;
}
function findGiveaway(db, guild, reference) {
  requireValue(typeof reference === 'string', 'Enter a giveaway ID, message ID or message link.');
  const link = /^https:\/\/(?:(?:canary|ptb)\.)?discord(?:app)?\.com\/channels\/([^/]+)\/([^/]+)\/([^/?#]+)\/?(?:[?#].*)?$/.exec(reference.trim());
  if (link) {
    requireValue(link[1] === guild, 'Giveaway not found in this server.');
    return db.prepare('SELECT * FROM engagement_giveaways WHERE guild_id=? AND channel_id=? AND message_id=?').get(guild, link[2], link[3]);
  }
  return giveaway(db, guild, reference.trim()) ||
    db.prepare('SELECT * FROM engagement_giveaways WHERE guild_id=? AND message_id=?').get(guild, reference.trim());
}
function giveawayEntries(db, guild, id) {
  return db.prepare('SELECT COUNT(*) AS n FROM engagement_entries WHERE guild_id=? AND giveaway_id=?').get(guild, id).n;
}
function listGiveaways(db, guild, status = 'active', page = 1) {
  requireValue(['active', 'all', 'ended', 'cancelled'].includes(status) && integer(page, 1, 10000), 'Invalid giveaway list filter or page.');
  const filter = status === 'active' ? "AND status IN ('open','paused','drawing')" : status === 'all' ? '' : 'AND status=?';
  const params = status === 'ended' || status === 'cancelled' ? [guild, status] : [guild];
  const total = db.prepare(`SELECT COUNT(*) AS n FROM engagement_giveaways WHERE guild_id=? ${filter}`).get(...params).n;
  const rows = db.prepare(`SELECT * FROM engagement_giveaways WHERE guild_id=? ${filter} ORDER BY ends_at DESC,giveaway_id DESC LIMIT 10 OFFSET ?`)
    .all(...params, (page - 1) * 10);
  return { rows, total, page };
}
function startGiveaway(db, guild, id, channel, message, prize, duration, count, now, options = {}) {
  requireValue(typeof prize === 'string' && prize.trim().length > 0 && prize.length <= 200, 'Enter a prize description of 1–200 characters.');
  requireValue(integer(duration, 60, 2592000), 'Choose a duration from 1 minute to 30 days.');
  requireValue(integer(count, 1, 20), 'Choose 1–20 winners.');
  requireValue(options.requiredRole == null || /^\d{1,24}$/.test(options.requiredRole), 'Invalid required role.');
  requireValue(options.bonusRole == null || /^\d{1,24}$/.test(options.bonusRole), 'Invalid bonus role.');
  requireValue(options.bonusRole ? (options.bonusWeight === undefined || integer(options.bonusWeight, 2, 100)) : options.bonusWeight === undefined,
    'Choose a bonus role and a whole total entry weight from 2 to 100.');
  const existing = giveaway(db, guild, id);
  if (existing) return { id };
  const active = db.prepare("SELECT COUNT(*) AS n FROM engagement_giveaways WHERE guild_id=? AND status IN ('open','paused','drawing')").get(guild).n;
  requireValue(active < 20, 'A server can have at most 20 open or paused giveaways.');
  db.prepare(`INSERT INTO engagement_giveaways(guild_id,giveaway_id,channel_id,message_id,prize,ends_at,winner_count)
    VALUES (?,?,?,?,?,?,?)`).run(guild, id, channel, message, prize.trim(), now + duration * 1000, count);
  if (options.requiredRole) db.prepare('INSERT INTO engagement_giveaway_options(guild_id,giveaway_id,required_role_id) VALUES (?,?,?)')
    .run(guild, id, options.requiredRole);
  const style = giveawaySettings(db, guild);
  db.prepare('INSERT INTO engagement_giveaway_styles VALUES (?,?,?,?,?)').run(guild, id, style.color, style.button_label, style.button_emoji);
  if (options.bonusRole) db.prepare('INSERT INTO engagement_giveaway_weights VALUES (?,?,?,?)').run(guild, id, options.bonusRole, options.bonusWeight ?? 2);
  return { id };
}
function enter(db, guild, id, user, now, roles = []) {
  const row = giveaway(db, guild, id);
  requireValue(row, 'This giveaway is unavailable. Use `/giveaway list` to find active giveaways.');
  requireValue(row.status !== 'paused', 'Entries are closed while this giveaway is paused. Try again when it resumes.');
  requireValue(row.status !== 'cancelled', 'Entries are closed because this giveaway was cancelled.');
  requireValue(row.status === 'open' && now < row.ends_at, 'Entries are closed. Use `/giveaway info` to check the draw.');
  const required = giveawayOptions(db, guild, id).required_role_id;
  requireValue(!required || roles.includes(required), `You need <@&${required}> to enter this giveaway. Keep that role through the draw.`);
  const previous = db.prepare('SELECT 1 FROM engagement_entries WHERE guild_id=? AND giveaway_id=? AND user_id=?').get(guild, id, user);
  if (previous) return { id, entered: true, alreadyEntered: true };
  // Keep the deadline and capacity check in the insert itself, including for direct callers.
  const result = db.prepare(`INSERT INTO engagement_entries(guild_id,giveaway_id,user_id,entered_at)
    SELECT ?,?,?,? WHERE EXISTS (SELECT 1 FROM engagement_giveaways WHERE guild_id=? AND giveaway_id=? AND status='open' AND ends_at>?)
    AND (SELECT COUNT(*) FROM engagement_entries WHERE guild_id=? AND giveaway_id=?)<10000
    ON CONFLICT(guild_id,giveaway_id,user_id) DO NOTHING`).run(guild, id, user, now, guild, id, now, guild, id);
  requireValue(result.changes > 0 || db.prepare('SELECT 1 FROM engagement_entries WHERE guild_id=? AND giveaway_id=? AND user_id=?').get(guild, id, user),
    'This giveaway is closed or has reached its 10,000 entry limit.');
  return { id, entered: true };
}
function leaveGiveaway(db, guild, id, user, now) {
  const row = giveaway(db, guild, id);
  requireValue(row && (row.status === 'paused' || (row.status === 'open' && now < row.ends_at)), 'This giveaway is closed or unavailable.');
  db.prepare('DELETE FROM engagement_entries WHERE guild_id=? AND giveaway_id=? AND user_id=?').run(guild, id, user);
  return { id, entered: false };
}
function updateGiveaway(db, guild, id, action, now, changes = {}) {
  const row = giveaway(db, guild, id);
  requireValue(row, 'Giveaway not found in this server.');
  requireValue(['pause', 'resume', 'cancel', 'edit'].includes(action), 'Invalid giveaway action.');
  if ((action === 'pause' && row.status === 'paused') || (action === 'resume' && row.status === 'open') ||
      (action === 'cancel' && row.status === 'cancelled')) return { id, status: row.status };
  requireValue(row.status === 'open' || row.status === 'paused' || (action === 'cancel' && row.status === 'drawing'), 'This giveaway has already ended or been cancelled.');
  requireValue(action === 'cancel' || row.status === 'paused' || now < row.ends_at, 'This giveaway has reached its deadline.');
  let status = row.status; let endsAt = row.ends_at;
  let remaining = giveawayOptions(db, guild, id).remaining_ms;
  if (action === 'pause') { status = 'paused'; remaining = row.ends_at - now; }
  if (action === 'resume') {
    requireValue(row.status === 'paused' && integer(remaining, 1, 2592000000), 'This giveaway cannot be resumed.');
    status = 'open'; endsAt = now + remaining; remaining = null;
  }
  if (action === 'cancel') { status = 'cancelled'; remaining = null; }
  if (action === 'edit') {
    requireValue(Object.keys(changes).length > 0 && Object.keys(changes).every(key => ['prize', 'duration', 'count'].includes(key)), 'Choose a prize, duration or winner count to edit.');
    requireValue(changes.prize === undefined || (typeof changes.prize === 'string' && changes.prize.trim().length > 0 && changes.prize.length <= 200), 'Use a prize description of 1–200 characters.');
    requireValue(changes.duration === undefined || integer(changes.duration, 60, 2592000), 'Choose a duration from 1 minute to 30 days.');
    requireValue(changes.count === undefined || integer(changes.count, 1, 20), 'Choose 1–20 winners.');
    if (changes.duration !== undefined) {
      if (status === 'paused') remaining = changes.duration * 1000;
      else endsAt = now + changes.duration * 1000;
    }
  }
  db.prepare(`INSERT INTO engagement_giveaway_options(guild_id,giveaway_id,remaining_ms) VALUES (?,?,?)
    ON CONFLICT(guild_id,giveaway_id) DO UPDATE SET remaining_ms=excluded.remaining_ms`).run(guild, id, remaining);
  db.prepare(`UPDATE engagement_giveaways SET status=?,ends_at=?,prize=?,winner_count=?,version=version+1,delivery_at=0,delivery_attempts=0
    WHERE guild_id=? AND giveaway_id=?`).run(status, endsAt, changes.prize?.trim() ?? row.prize, changes.count ?? row.winner_count, guild, id);
  if (action === 'cancel') {
    const job = db.prepare('SELECT request_id FROM engagement_giveaway_draw_jobs WHERE guild_id=? AND giveaway_id=?').get(guild, id);
    if (job) db.prepare(`UPDATE engagement_receipts SET result=? WHERE guild_id=? AND action IN ('giveaway:end','giveaway:reroll') AND json_extract(result,'$.jobId')=?`)
      .run(JSON.stringify({ id, error: 'This giveaway was cancelled.' }), guild, job.request_id);
    db.prepare('DELETE FROM engagement_giveaway_draw_jobs WHERE guild_id=? AND giveaway_id=?').run(guild, id);
  }
  return { id, status };
}
function draw(db, guild, id, reroll, now, verifiedWeights) {
  const row = giveaway(db, guild, id);
  requireValue(row, 'Giveaway not found in this server.');
  if (!reroll && row.status === 'ended') return { id, winners: JSON.parse(row.winners), round: row.round };
  requireValue(row.status !== 'cancelled', 'This giveaway was cancelled.');
  requireValue(!reroll || row.status === 'ended', 'End the giveaway before rerolling.');
  const previous = new Set(JSON.parse(row.history));
  requireValue(verifiedWeights === undefined || (verifiedWeights instanceof Map && [...verifiedWeights.values()].every(weight => integer(weight, 1, 100))), 'Invalid verified giveaway weights.');
  const eligible = db.prepare('SELECT user_id FROM engagement_entries WHERE guild_id=? AND giveaway_id=? ORDER BY user_id LIMIT 10000').all(guild, id)
    .map(entry => entry.user_id).filter(user => !previous.has(user) && (verifiedWeights === undefined || verifiedWeights.has(user)))
    .map(user => ({ user, weight: verifiedWeights?.get(user) ?? 1 }));
  requireValue(!reroll || eligible.length > 0, 'There are no entrants who have not already won.');
  const winners = sampleGiveaway(eligible, row.winner_count);
  const round = row.round + 1;
  db.prepare(`UPDATE engagement_giveaways SET status='ended',ends_at=MIN(ends_at,?),round=?,winners=?,history=?,
    version=version+1,delivery_at=0,delivery_attempts=0 WHERE guild_id=? AND giveaway_id=?`)
    .run(now, round, JSON.stringify(winners), JSON.stringify([...previous, ...winners]), guild, id);
  return { id, winners, round };
}

module.exports = { MAX, DAY, CLAIMS, InputError, requireValue, init, transaction, once, level, progress, settings, configureXP, member,
  optIn, earnXP, xpRules, configureXPRule, xpPolicy, adjustXP, voiceSettings, configureVoiceXP, rank, leaders, rewards, reward, adjustPoints, claim, pay, shop, stock, removeItem, buy, inventory,
  giveaway, giveawayOptions, giveawayWeight, giveawaySettings, giveawayStyle, configureGiveaways, findGiveaway, giveawayEntries, listGiveaways,
  startGiveaway, enter, leaveGiveaway, updateGiveaway, draw };

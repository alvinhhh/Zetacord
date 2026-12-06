const initialized = new WeakSet();
const runtimes = new WeakMap();

function init(db) {
  if (initialized.has(db)) return;
  db.exec(`
    CREATE TABLE IF NOT EXISTS mt_reminders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
      body TEXT NOT NULL, due_ms INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'pending',
      lease_ms INTEGER NOT NULL DEFAULT 0, attempts INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS mt_reminders_due ON mt_reminders(state, due_ms);
    CREATE TABLE IF NOT EXISTS mt_afk (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, reason TEXT NOT NULL, since_ms INTEGER NOT NULL,
      PRIMARY KEY (guild_id, user_id)
    );
    CREATE TABLE IF NOT EXISTS mt_highlights (
      guild_id TEXT NOT NULL, user_id TEXT NOT NULL, keyword TEXT NOT NULL,
      PRIMARY KEY (guild_id, user_id, keyword)
    );
    CREATE TABLE IF NOT EXISTS mt_starboards (
      guild_id TEXT PRIMARY KEY, channel_id TEXT NOT NULL, threshold INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mt_stars (
      guild_id TEXT NOT NULL, source_id TEXT NOT NULL, source_channel_id TEXT NOT NULL,
      board_channel_id TEXT NOT NULL, board_message_id TEXT NOT NULL,
      PRIMARY KEY (guild_id, source_id)
    );
    CREATE TABLE IF NOT EXISTS mt_forms (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, name TEXT NOT NULL, prompt TEXT NOT NULL,
      channel_id TEXT NOT NULL, UNIQUE (guild_id, name)
    );
    CREATE TABLE IF NOT EXISTS mt_form_sessions (
      token TEXT PRIMARY KEY, guild_id TEXT NOT NULL, user_id TEXT NOT NULL,
      form_id INTEGER NOT NULL, expires_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mt_submissions (
      id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, user_id TEXT NOT NULL, form_id INTEGER NOT NULL,
      form_name TEXT NOT NULL, channel_id TEXT NOT NULL, body TEXT NOT NULL, created_ms INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', lease_ms INTEGER NOT NULL DEFAULT 0,
      attempts INTEGER NOT NULL DEFAULT 0, due_ms INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mt_voice_config (
      guild_id TEXT PRIMARY KEY, lobby_id TEXT NOT NULL, user_limit INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS mt_voice_rooms (
      guild_id TEXT NOT NULL, owner_id TEXT NOT NULL, channel_id TEXT NOT NULL UNIQUE,
      lobby_id TEXT NOT NULL, created_ms INTEGER NOT NULL, PRIMARY KEY (guild_id, owner_id)
    );
    CREATE TABLE IF NOT EXISTS mt_counter_sources (
      guild_id TEXT, kind TEXT, source TEXT NOT NULL, PRIMARY KEY(guild_id,kind));
    CREATE TABLE IF NOT EXISTS mt_counter_styles (
      guild_id TEXT,kind TEXT,template TEXT,notation TEXT,role_id TEXT,PRIMARY KEY(guild_id,kind));
    CREATE TABLE IF NOT EXISTS mt_counters (
      guild_id TEXT NOT NULL, kind TEXT NOT NULL, channel_id TEXT NOT NULL,
      updated_ms INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (guild_id, kind), UNIQUE (guild_id, channel_id)
    );
  `);
  initialized.add(db);
}

function runtime(db) {
  init(db);
  if (!runtimes.has(db)) runtimes.set(db, { locks: new Map(), cooldowns: new Map(), ticking: false });
  return runtimes.get(db);
}

async function locked(db, key, fn) {
  const locks = runtime(db).locks;
  const previous = locks.get(key) || Promise.resolve();
  const current = previous.catch(() => {}).then(fn);
  locks.set(key, current);
  try { return await current; }
  finally { if (locks.get(key) === current) locks.delete(key); }
}

function cooldown(db, key, now, duration) {
  const map = runtime(db).cooldowns;
  if ((map.get(key) || 0) > now) return false;
  if (map.size > 5000) for (const [k, expiry] of map) if (expiry <= now) map.delete(k);
  if (map.size > 10000) return false;
  map.set(key, now + duration);
  return true;
}

function home(context, guildId) {
  return Boolean(guildId && context.config?.server?.id === guildId);
}

function fail(message) { const error = new Error(message); error.expose = true; throw error; }

const quiet = { parse: [], repliedUser: false };
module.exports = { init, runtime, locked, cooldown, home, fail, quiet };

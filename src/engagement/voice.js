const { statement } = require('../sql');
const store = require('./store');

const MINUTE = 60000;
const MAX_GAP = 90000;
const runtimes = new WeakMap();
function runtime(db) {
  let current = runtimes.get(db);
  if (!current) { current = { active: false, guilds: new Map(), observed: new Map() }; runtimes.set(db, current); }
  return current;
}
const allowed = (guild, context) => guild && guild.available !== false && (!context.config?.server?.id || guild.id === context.config.server.id);
function clear(db, context) {
  if (context.config?.server?.id) statement(db, 'DELETE FROM engagement_voice_sessions WHERE guild_id=?').run(context.config.server.id);
  else statement(db, 'DELETE FROM engagement_voice_sessions').run();
}
function candidates(guild, db, config, members) {
  if (!config.enabled) return new Map();
  const present = [];
  const rules = store.xpRules(db, guild.id);
  const rolePolicy = rules.some(rule => rule.kind === 'role');
  for (const state of guild.voiceStates?.cache?.values() || []) {
    const member = state.member; const user = member?.user;
    if (!user || user.bot || !state.channelId || state.channelId === guild.afkChannelId ||
      state.deaf || state.selfDeaf || state.serverDeaf || state.suppress) continue;
    const enrolled = members.get(user.id) ?? statement(db,
      'SELECT opted_in FROM engagement_members WHERE guild_id=? AND user_id=?').get(guild.id, user.id);
    if (!enrolled?.opted_in) continue;
    const roles = rolePolicy && member.roles?.cache ? [...member.roles.cache.keys()] : undefined;
    const policy = store.xpPolicy(db, guild.id, { channelId: state.channelId, parentId: state.channel?.parentId, roles }, rules);
    const amount = Math.floor(config.amount * policy.multiplier / 10000);
    if (policy.eligible && amount > 0) present.push({ user: user.id, channel: state.channelId, amount });
  }
  // An eligible enrolled peer is required. Bots, deaf members and opted-out members cannot supply it.
  const counts = new Map();
  for (const entry of present) counts.set(entry.channel, (counts.get(entry.channel) || 0) + 1);
  return new Map(present.filter(entry => counts.get(entry.channel) >= 2).map(entry => [entry.user, entry]));
}
function observe(guild, context, now, event = false, baseline = false) {
  const db = context.db; const current = runtime(db);
  if (!current.active || !allowed(guild, context) || !Number.isSafeInteger(now) || now < 0 || now < (current.observed.get(guild.id) ?? 0)) return [];
  current.guilds.set(guild.id, guild); current.observed.set(guild.id, now);
  return store.transaction(db, () => {
    // Read policy and membership once per synchronous transaction. Recheck
    // every observation, including transitions to a different channel.
    const config = store.voiceSettings(db, guild.id);
    const previous = statement(db, `SELECT s.*, m.opted_in, m.xp FROM engagement_voice_sessions s
      LEFT JOIN engagement_members m USING (guild_id, user_id) WHERE s.guild_id=?`).all(guild.id);
    const members = new Map(previous.map(row => [row.user_id, row]));
    const next = candidates(guild, db, config, members);
    const results = [];
    const retained = new Set();
    for (const row of previous) {
      const candidate = next.get(row.user_id);
      const continuous = candidate && candidate.channel === row.channel_id && candidate.amount === row.amount;
      const elapsed = now - row.observed_at;
      let pending = row.pending_ms;
      // A voice event confirms the preceding state up to its transition. A periodic tick
      // only confirms an interval when the cached member is still eligible in that state.
      if (!baseline && row.opted_in && config.enabled && (event || continuous) && elapsed >= 0 && elapsed <= MAX_GAP) {
        pending += elapsed;
        const minutes = Math.floor(pending / MINUTE); pending %= MINUTE;
        if (minutes > 0 && row.xp < store.MAX) {
          const xp = Math.min(store.MAX, row.xp + minutes * row.amount);
          statement(db, 'UPDATE engagement_members SET xp=? WHERE guild_id=? AND user_id=? AND opted_in=1').run(xp, guild.id, row.user_id);
          results.push({ guild, user: row.user_id, earned: { xp, level: store.level(xp), previousLevel: store.level(row.xp) } });
        }
      } else pending = 0;
      if (continuous) {
        statement(db, 'UPDATE engagement_voice_sessions SET observed_at=?,pending_ms=? WHERE guild_id=? AND user_id=?')
          .run(now, pending, guild.id, row.user_id);
        retained.add(row.user_id);
      } else statement(db, 'DELETE FROM engagement_voice_sessions WHERE guild_id=? AND user_id=?').run(guild.id, row.user_id);
    }
    for (const entry of next.values()) {
      if (retained.has(entry.user)) continue;
      statement(db, 'INSERT INTO engagement_voice_sessions VALUES (?,?,?,?,?,?)').run(guild.id, entry.user, entry.channel, now, 0, entry.amount);
    }
    return results;
  });
}
function ready(client, context, now = Date.now()) {
  const current = runtime(context.db);
  current.active = true; current.guilds.clear(); current.observed.clear(); clear(context.db, context);
  for (const guild of client.guilds?.cache?.values() || []) if (allowed(guild, context)) observe(guild, context, now, false, true);
}
function suspend(context) {
  const current = runtime(context.db);
  current.active = false; current.guilds.clear(); current.observed.clear(); clear(context.db, context);
}
function voiceStateUpdate(oldState, newState, context, now = Date.now()) {
  const guild = newState?.guild || oldState?.guild;
  return observe(guild, context, now, true);
}
function tick(client, context, now = Date.now()) {
  const current = runtime(context.db);
  if (!current.active) return [];
  if (client.isReady && !client.isReady()) { suspend(context); return []; }
  const guilds = client.guilds?.cache || current.guilds;
  for (const id of current.guilds.keys()) {
    if (guilds.has(id)) continue;
    statement(context.db, 'DELETE FROM engagement_voice_sessions WHERE guild_id=?').run(id);
    current.guilds.delete(id); current.observed.delete(id);
  }
  const results = [];
  for (const guild of guilds.values()) {
    if (context.config?.server?.id && guild.id !== context.config.server.id) continue;
    if (!allowed(guild, context)) {
      statement(context.db, 'DELETE FROM engagement_voice_sessions WHERE guild_id=?').run(guild.id);
      current.guilds.delete(guild.id); current.observed.delete(guild.id); continue;
    }
    results.push(...observe(guild, context, now));
  }
  return results;
}

module.exports = { ready, resume: ready, suspend, voiceStateUpdate, tick, MAX_GAP };

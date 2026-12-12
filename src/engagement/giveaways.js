const { statement } = require('../sql');
const store = require('./store');

const running = new WeakMap();
const job = (db, guild, id) => db.prepare('SELECT * FROM engagement_giveaway_draw_jobs WHERE guild_id=? AND giveaway_id=?').get(guild, id);
function request(db, guild, id, reroll, requestId, now) {
  const row = store.giveaway(db, guild, id);
  store.requireValue(row, 'Giveaway not found in this server.');
  if (!reroll && row.status === 'ended') return { id, winners: JSON.parse(row.winners), round: row.round };
  store.requireValue(row.status !== 'cancelled', 'This giveaway was cancelled.');
  store.requireValue(!reroll || row.status === 'ended', 'End the giveaway before rerolling.');
  const previous = job(db, guild, id);
  if (previous) {
    store.requireValue(previous.kind === (reroll ? 'reroll' : 'end'), 'Another draw is already pending.');
    return { id, pending: true, jobId: previous.request_id };
  }
  db.prepare('INSERT INTO engagement_giveaway_draw_jobs(guild_id,giveaway_id,kind,expected_round,request_id) VALUES (?,?,?,?,?)')
    .run(guild, id, reroll ? 'reroll' : 'end', row.round, requestId);
  if (!reroll) db.prepare(`UPDATE engagement_giveaways SET status='drawing',ends_at=MIN(ends_at,?),version=version+1,
    delivery_at=0,delivery_attempts=0 WHERE guild_id=? AND giveaway_id=?`).run(now, guild, id);
  return { id, pending: true, jobId: requestId };
}
function pending(db, guild, now) {
  return statement(db, `SELECT guild_id,giveaway_id FROM engagement_giveaway_draw_jobs WHERE next_at<=?${guild ? ' AND guild_id=?' : ''}
    ORDER BY next_at,guild_id,giveaway_id LIMIT 25`).all(...(guild ? [now, guild] : [now]));
}
function complete(db, guild, id, requestId, result) {
  db.prepare(`UPDATE engagement_receipts SET result=? WHERE guild_id=? AND action IN ('giveaway:end','giveaway:reroll')
    AND json_extract(result,'$.jobId')=?`).run(JSON.stringify(result), guild, requestId);
  db.prepare('DELETE FROM engagement_giveaway_draw_jobs WHERE guild_id=? AND giveaway_id=? AND request_id=?').run(guild, id, requestId);
}
function receipt(db, guild, requestId) {
  const row = db.prepare('SELECT result FROM engagement_receipts WHERE guild_id=? AND interaction_id=?').get(guild, requestId);
  return row ? JSON.parse(row.result) : null;
}
async function verify(guild, users, requiredRole, bonus) {
  if (!users.length) return new Map();
  if (!guild?.members?.fetch || guild.available === false) throw new Error('Giveaway membership verification is unavailable.');
  const weights = new Map(); let cursor = 0; let failure;
  await Promise.all(Array.from({ length: Math.min(4, users.length) }, async () => {
    while (!failure && cursor < users.length) {
      const user = users[cursor++];
      try {
        const member = await guild.members.fetch({ user, force: true, cache: false });
        if (!member) throw new Error('Discord returned no confirmed member.');
        if (member.user?.id !== user || typeof member.user?.bot !== 'boolean') throw new Error('Discord returned incomplete member data.');
        if (member.user.bot) continue;
        const roles = member.roles?.cache;
        if ((requiredRole || bonus) && typeof roles?.has !== 'function') throw new Error('Discord returned incomplete role data.');
        if (requiredRole && !roles.has(requiredRole)) continue;
        weights.set(user, bonus && roles.has(bonus.role_id) ? bonus.weight : 1);
      } catch (error) {
        // Only a definitive Unknown Member is an exclusion. Timeouts, denied access,
        // missing data and other errors suspend the entire draw, never a subset.
        if (error.code !== 10007) failure ||= error;
      }
    }
  }));
  if (failure) throw failure;
  return weights;
}
async function perform(client, context, guildId, id, now = Date.now(), guildHint) {
  const db = context.db;
  let locks = running.get(db); if (!locks) { locks = new Set(); running.set(db, locks); }
  const key = `${guildId}:${id}`;
  if (locks.has(key)) return false;
  const current = job(db, guildId, id);
  if (!current || current.next_at > now) return false;
  locks.add(key);
  try {
    const row = store.giveaway(db, guildId, id);
    if (!row || row.round !== current.expected_round || (current.kind === 'end' ? row.status !== 'drawing' : row.status !== 'ended')) {
      store.transaction(db, () => complete(db, guildId, id, current.request_id, { id, error: 'The giveaway changed before its eligibility check completed.' }));
      return false;
    }
    const prior = new Set(JSON.parse(row.history));
    const users = db.prepare('SELECT user_id FROM engagement_entries WHERE guild_id=? AND giveaway_id=? ORDER BY user_id LIMIT 10000')
      .all(guildId, id).map(entry => entry.user_id).filter(user => !prior.has(user));
    let guild = guildHint;
    if (users.length && !guild) guild = client.guilds?.cache?.get(guildId) || await client.guilds?.fetch?.(guildId);
    if (guild && guild.id !== guildId) throw new Error('Giveaway membership server does not match.');
    const weights = await verify(guild, users, store.giveawayOptions(db, guildId, id).required_role_id, store.giveawayWeight(db, guildId, id));
    return store.transaction(db, () => {
      const latestJob = job(db, guildId, id); const latest = store.giveaway(db, guildId, id);
      if (latestJob?.request_id !== current.request_id || !latest || latest.version !== row.version || latest.round !== row.round || latest.status !== row.status) return false;
      if (current.kind === 'reroll' && !weights.size) {
        complete(db, guildId, id, current.request_id, { id, error: 'There are no eligible entrants who have not already won. Previous winners are unchanged.' });
        return true;
      }
      const result = store.draw(db, guildId, id, current.kind === 'reroll', now, weights);
      complete(db, guildId, id, current.request_id, result);
      return true;
    });
  } catch (error) {
    const latest = job(db, guildId, id);
    if (latest?.request_id === current.request_id) db.prepare(`UPDATE engagement_giveaway_draw_jobs SET attempts=attempts+1,next_at=?
      WHERE guild_id=? AND giveaway_id=? AND request_id=?`).run(now + Math.min(3600000, 60000 * 2 ** Math.min(latest.attempts, 6)), guildId, id, current.request_id);
    context.logger?.warn?.('Giveaway eligibility check postponed', error);
    return false;
  } finally { locks.delete(key); }
}

module.exports = { request, pending, job, receipt, verify, perform };

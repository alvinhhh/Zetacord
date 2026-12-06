'use strict';
const initialized = new WeakSet(), locks = new WeakMap();
function init(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS arena_profiles (
    guild TEXT NOT NULL,user TEXT NOT NULL,card TEXT,challenge_at INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(guild,user));
    CREATE TABLE IF NOT EXISTS arena_training (
    guild TEXT NOT NULL,user TEXT NOT NULL,card TEXT NOT NULL,drills INTEGER NOT NULL DEFAULT 0,
    train_at INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(guild,user,card));
    CREATE TABLE IF NOT EXISTS arena_matches (
    id TEXT PRIMARY KEY,guild TEXT NOT NULL,channel TEXT NOT NULL,message TEXT,
    a TEXT NOT NULL,b TEXT NOT NULL,card_a TEXT NOT NULL,card_b TEXT NOT NULL,
    state TEXT NOT NULL,version INTEGER NOT NULL DEFAULT 0,turns INTEGER NOT NULL DEFAULT 0,
    next_user TEXT NOT NULL,combat TEXT NOT NULL,created INTEGER NOT NULL,expires INTEGER NOT NULL,
    winner TEXT,result TEXT,rated INTEGER NOT NULL DEFAULT 0,resume_at INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS arena_live ON arena_matches(guild,state,expires);
    CREATE TABLE IF NOT EXISTS arena_rankings (
    guild TEXT NOT NULL,user TEXT NOT NULL,wins INTEGER NOT NULL DEFAULT 0,losses INTEGER NOT NULL DEFAULT 0,
    draws INTEGER NOT NULL DEFAULT 0,points INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(guild,user));
    CREATE TABLE IF NOT EXISTS arena_command_receipts (
    guild TEXT NOT NULL,interaction TEXT NOT NULL,user TEXT NOT NULL,channel TEXT NOT NULL,
    action TEXT NOT NULL,request TEXT NOT NULL,result TEXT NOT NULL,created INTEGER NOT NULL,PRIMARY KEY(guild,interaction));
    CREATE TABLE IF NOT EXISTS arena_pair_limits (
    guild TEXT NOT NULL,pair TEXT NOT NULL,next_ms INTEGER NOT NULL,PRIMARY KEY(guild,pair));`);
  initialized.add(db);
}
function atomic(db, fn) {
  init(db); db.exec('SAVEPOINT arena_change');
  try { const result = fn(); db.exec('RELEASE arena_change'); return result; }
  catch (error) { db.exec('ROLLBACK TO arena_change; RELEASE arena_change'); throw error; }
}
async function locked(db, key, fn) {
  let map = locks.get(db); if (!map) locks.set(db, map = new Map());
  const previous = map.get(key) ?? Promise.resolve(); const current = previous.catch(() => {}).then(fn); map.set(key, current);
  try { return await current; } finally { if (map.get(key) === current) map.delete(key); }
}
function match(db, id) { return db.prepare('SELECT * FROM arena_matches WHERE id=?').get(id); }
function expire(db, guild, now) {
  db.prepare("UPDATE arena_matches SET state='expired',version=version+1,result='The arena clock expired. No ranking changes.' WHERE guild=? AND state IN ('pending','active') AND expires<=?").run(guild, now);
}
function live(db, guild, user, now) { expire(db, guild, now); return db.prepare("SELECT * FROM arena_matches WHERE guild=? AND state IN ('pending','active') AND (a=? OR b=?) ORDER BY created DESC LIMIT 1").get(guild, user, user); }
function owned(db, guild, user, id) {
  return db.prepare("SELECT c.* FROM card_owners o JOIN cards c ON c.id=o.card AND c.guild IN ('',o.guild) WHERE o.guild=? AND o.user=? AND o.card=? ORDER BY CASE WHEN c.guild=? THEN 0 ELSE 1 END LIMIT 1").get(guild, user, id, guild);
}
function profile(db, guild, user) { return db.prepare('SELECT * FROM arena_profiles WHERE guild=? AND user=?').get(guild, user); }
function drills(db, guild, user, card) { return db.prepare('SELECT * FROM arena_training WHERE guild=? AND user=? AND card=?').get(guild, user, card) ?? { drills: 0, train_at: 0 }; }
function finish(db, row, winner, result, now, eligible = true) {
  if (!['pending', 'active'].includes(row.state)) return match(db, row.id);
  const pair = [row.a, row.b].sort().join(':');
  const limit = db.prepare('SELECT next_ms FROM arena_pair_limits WHERE guild=? AND pair=?').get(row.guild, pair)?.next_ms ?? 0;
  const rated = eligible && row.state === 'active' && row.turns >= 2 && limit <= now;
  const changed = db.prepare("UPDATE arena_matches SET state='finished',winner=?,result=?,rated=?,version=version+1 WHERE id=? AND version=? AND state=?").run(winner, result, Number(rated), row.id, row.version, row.state);
  if (!changed.changes) return match(db, row.id);
  if (rated) {
    db.prepare('INSERT INTO arena_pair_limits VALUES(?,?,?) ON CONFLICT(guild,pair) DO UPDATE SET next_ms=excluded.next_ms').run(row.guild, pair, now + 3600000);
    for (const user of [row.a, row.b]) {
      const win = Number(winner === user), loss = Number(Boolean(winner) && winner !== user), draw = Number(!winner);
      db.prepare(`INSERT INTO arena_rankings(guild,user,wins,losses,draws,points) VALUES(?,?,?,?,?,?)
        ON CONFLICT(guild,user) DO UPDATE SET wins=wins+excluded.wins,losses=losses+excluded.losses,
        draws=draws+excluded.draws,points=points+excluded.points`).run(row.guild, user, win, loss, draw, win * 3 + draw);
    }
  }
  return match(db, row.id);
}
module.exports = { init, atomic, locked, match, expire, live, owned, profile, drills, finish };

'use strict';
const { randomUUID } = require('node:crypto');
const initialized = new WeakSet();
function init(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS server_workflows (
    guild_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL, actor_id TEXT NOT NULL,
    spec TEXT NOT NULL, revision TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
    last_error TEXT, PRIMARY KEY(guild_id,kind,name));
    CREATE TABLE IF NOT EXISTS workflow_limits (
    guild_id TEXT NOT NULL, scope TEXT NOT NULL, next_ms INTEGER NOT NULL,
    PRIMARY KEY(guild_id,scope));`);
  initialized.add(db);
}
const stores = new WeakMap();
function store(db) {
  if (stores.has(db)) return stores.get(db);
  init(db);
  const decode = row => row ? { ...row, spec: JSON.parse(row.spec) } : null;
  const api = {
    get(guild, kind, name) { return decode(db.prepare('SELECT * FROM server_workflows WHERE guild_id=? AND kind=? AND name=?').get(guild, kind, name)); },
    list(guild, kind) { return db.prepare('SELECT * FROM server_workflows WHERE guild_id=? AND kind=? ORDER BY name').all(guild, kind).map(decode); },
    put(guild, kind, name, actor, spec, enabled = true) {
      if (!this.get(guild, kind, name) && this.list(guild, kind).length >= 50) throw Object.assign(new Error('Remove a configuration first. The limit is 50 per feature.'), { expose: true });
      db.prepare(`INSERT INTO server_workflows(guild_id,kind,name,actor_id,spec,revision,enabled) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(guild_id,kind,name) DO UPDATE SET actor_id=excluded.actor_id,spec=excluded.spec,
        revision=excluded.revision,enabled=excluded.enabled,last_error=NULL`).run(guild, kind, name, actor, JSON.stringify(spec), randomUUID(), Number(enabled));
      return this.get(guild, kind, name);
    },
    current(row) { return this.get(row.guild_id, row.kind, row.name)?.revision === row.revision; },
    remove(row) { return db.prepare('DELETE FROM server_workflows WHERE guild_id=? AND kind=? AND name=? AND revision=?').run(row.guild_id, row.kind, row.name, row.revision).changes; },
    error(row, error) {
      const text = error.expose ? error.message : `Discord action failed (${/^[a-zA-Z0-9_-]{1,32}$/.test(String(error.code ?? '')) ? error.code : 'unknown'}).`;
      db.prepare('UPDATE server_workflows SET last_error=? WHERE guild_id=? AND kind=? AND name=? AND revision=?').run(text.slice(0, 240), row.guild_id, row.kind, row.name, row.revision);
    },
    available(guild, scopes, now) {
      return scopes.every(([scope]) => (db.prepare('SELECT next_ms FROM workflow_limits WHERE guild_id=? AND scope=?').get(guild, scope)?.next_ms ?? 0) <= now);
    },
    claim(guild, scopes, now) {
      // All scopes are claimed in a single synchronous transaction before any Discord request.
      db.exec('SAVEPOINT workflow_claim');
      try {
        for (const [scope, duration] of scopes) {
          const result = db.prepare(`INSERT INTO workflow_limits(guild_id,scope,next_ms) VALUES(?,?,?)
            ON CONFLICT(guild_id,scope) DO UPDATE SET next_ms=excluded.next_ms WHERE workflow_limits.next_ms<=?`).run(guild, scope, now + duration, now);
          if (!result.changes) { db.exec('ROLLBACK TO workflow_claim; RELEASE workflow_claim'); return false; }
        }
        db.prepare('DELETE FROM workflow_limits WHERE next_ms<=?').run(now);
        db.exec('RELEASE workflow_claim'); return true;
      } catch (error) { db.exec('ROLLBACK TO workflow_claim; RELEASE workflow_claim'); throw error; }
    },
  };
  stores.set(db, api);
  return api;
}
module.exports = { init, store };

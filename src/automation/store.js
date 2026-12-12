'use strict';

const { randomUUID } = require('node:crypto');
const calendar = require('./calendar');
const initialized = new WeakSet();
function init(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS automation_rules (
    guild_id TEXT NOT NULL, kind TEXT NOT NULL, name TEXT NOT NULL,
    actor_id TEXT NOT NULL, data TEXT NOT NULL,
    next_ms INTEGER NOT NULL DEFAULT 0, interval_ms INTEGER NOT NULL DEFAULT 0,
    revision TEXT NOT NULL, last_error TEXT,
    PRIMARY KEY(guild_id, kind, name)
  );
  CREATE INDEX IF NOT EXISTS automation_due ON automation_rules(next_ms) WHERE interval_ms > 0;
  CREATE INDEX IF NOT EXISTS automation_scheduled_due ON automation_rules(next_ms) WHERE next_ms > 0;
  CREATE TABLE IF NOT EXISTS automation_cooldowns (
    guild_id TEXT NOT NULL, scope TEXT NOT NULL, next_ms INTEGER NOT NULL,
    PRIMARY KEY(guild_id, scope)
  );`);
  initialized.add(db);
}

const stores = new WeakMap();
function store(db) {
  if (stores.has(db)) return stores.get(db);
  init(db);
  const decode = row => row ? { ...row, data: JSON.parse(row.data) } : null;
  const api = {
    get(guild, kind, name) {
      return decode(db.prepare('SELECT * FROM automation_rules WHERE guild_id=? AND kind=? AND name=?').get(guild, kind, name));
    },
    list(guild, kind) {
      return db.prepare('SELECT * FROM automation_rules WHERE guild_id=? AND kind=? ORDER BY name').all(guild, kind).map(decode);
    },
    put(guild, kind, name, actor, data, interval = 0, now = Date.now()) {
      if (data.calendar) {
        if (kind !== 'timedpost' || interval) throw Object.assign(new Error('Calendar schedules apply only to timed posts and cannot include an interval.'), { expose: true });
        data = { ...data, calendar: calendar.normalize(data.calendar) };
      }
      const next = data.calendar ? calendar.next(data.calendar, now) : interval ? now + interval : 0;
      const existing = this.get(guild, kind, name);
      if (!existing && this.list(guild, kind).length >= 100) {
        throw Object.assign(new Error('Remove a rule first. The limit is 100 per feature per server.'), { expose: true });
      }
      db.prepare(`INSERT INTO automation_rules (guild_id,kind,name,actor_id,data,next_ms,interval_ms,revision)
        VALUES(?,?,?,?,?,?,?,?) ON CONFLICT(guild_id,kind,name) DO UPDATE SET
        actor_id=excluded.actor_id,data=excluded.data,next_ms=excluded.next_ms,interval_ms=excluded.interval_ms,
        revision=excluded.revision,last_error=NULL`)
        .run(guild, kind, name, actor, JSON.stringify(data), next, interval, randomUUID());
    },
    remove(guild, kind, name) {
      return db.prepare('DELETE FROM automation_rules WHERE guild_id=? AND kind=? AND name=?').run(guild, kind, name).changes;
    },
    due(now, guild) {
      return db.prepare(`SELECT * FROM automation_rules WHERE next_ms>0 AND next_ms<=? AND guild_id=?
        ORDER BY next_ms,kind,name LIMIT 20`).all(now, guild).map(decode);
    },
    claim(row, now) {
      // Advance before the Discord call. Calendar schedules jump directly to the next future local time.
      const next = row.data.calendar ? calendar.next(row.data.calendar, now) : now + row.interval_ms;
      return db.prepare(`UPDATE automation_rules SET next_ms=?,last_error=NULL
        WHERE guild_id=? AND kind=? AND name=? AND next_ms=? AND revision=?`)
        .run(next, row.guild_id, row.kind, row.name, row.next_ms, row.revision).changes > 0;
    },
    current(row) {
      const live = this.get(row.guild_id, row.kind, row.name);
      return live?.revision === row.revision && live?.actor_id === row.actor_id;
    },
    error(row, error) {
      // Never persist Discord HTTP request payloads, tokens or raw errors.
      const code = error.expose ? error.message : `Discord action failed (${String(error.code ?? error.name ?? 'unknown').slice(0, 40)}).`;
      db.prepare('UPDATE automation_rules SET last_error=? WHERE guild_id=? AND kind=? AND name=? AND revision=?')
        .run(code.slice(0, 240), row.guild_id, row.kind, row.name, row.revision);
    },
    cooldown(guild, scope, now, duration) {
      return db.prepare(`INSERT INTO automation_cooldowns(guild_id,scope,next_ms) VALUES(?,?,?)
        ON CONFLICT(guild_id,scope) DO UPDATE SET next_ms=excluded.next_ms WHERE automation_cooldowns.next_ms<=?`)
        .run(guild, scope, now + duration, now).changes > 0;
    },
    cleanup(now) {
      db.prepare('DELETE FROM automation_cooldowns WHERE next_ms<=?').run(now);
    },
  };
  stores.set(db, api);
  return api;
}

module.exports = { init, store };

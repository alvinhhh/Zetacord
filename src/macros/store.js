'use strict';
const { randomUUID } = require('node:crypto');
const { fail } = require('../automation/safety');
const initialized = new WeakSet();
function init(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS server_macros (
    guild TEXT NOT NULL,name TEXT NOT NULL,actor TEXT NOT NULL,spec TEXT NOT NULL,revision TEXT NOT NULL,
    PRIMARY KEY(guild,name));
    CREATE TABLE IF NOT EXISTS macro_variables (
    guild TEXT NOT NULL,macro TEXT NOT NULL,scope TEXT NOT NULL,subject TEXT NOT NULL,key TEXT NOT NULL,value TEXT NOT NULL,
    PRIMARY KEY(guild,macro,scope,subject,key));
    CREATE TABLE IF NOT EXISTS macro_runs (
    guild TEXT NOT NULL,interaction TEXT NOT NULL,user TEXT NOT NULL,macro TEXT NOT NULL,output TEXT NOT NULL,expires INTEGER NOT NULL,
    PRIMARY KEY(guild,interaction));
    CREATE INDEX IF NOT EXISTS macro_runs_expiry ON macro_runs(expires);
    CREATE TABLE IF NOT EXISTS macro_cooldowns (
    guild TEXT NOT NULL,macro TEXT NOT NULL,user TEXT NOT NULL,next_ms INTEGER NOT NULL,
    PRIMARY KEY(guild,macro,user));`);
  initialized.add(db);
}
function atomic(db, fn) { init(db); db.exec('SAVEPOINT macro_change'); try { const value = fn(); db.exec('RELEASE macro_change'); return value; } catch (error) { db.exec('ROLLBACK TO macro_change; RELEASE macro_change'); throw error; } }
function get(db, guild, name) { init(db); const row = db.prepare('SELECT * FROM server_macros WHERE guild=? AND name=?').get(guild, name); return row ? { ...row, spec: JSON.parse(row.spec) } : null; }
function list(db, guild) { init(db); return db.prepare('SELECT name FROM server_macros WHERE guild=? ORDER BY name').all(guild).map(r => get(db, guild, r.name)); }
function put(db, guild, name, actor, spec) {
  init(db); if (!get(db, guild, name) && list(db, guild).length >= 50) fail('Remove a macro first. The server limit is 50.');
  db.prepare('INSERT INTO server_macros VALUES(?,?,?,?,?) ON CONFLICT(guild,name) DO UPDATE SET actor=excluded.actor,spec=excluded.spec,revision=excluded.revision').run(guild, name, actor, JSON.stringify(spec), randomUUID());
}
function remove(db, guild, name) {
  return atomic(db, () => {
    db.prepare('DELETE FROM macro_variables WHERE guild=? AND macro=?').run(guild, name);
    db.prepare('DELETE FROM macro_cooldowns WHERE guild=? AND macro=?').run(guild, name);
    return db.prepare('DELETE FROM server_macros WHERE guild=? AND name=?').run(guild, name).changes;
  });
}
function cleanup(db, now) { init(db); db.prepare('DELETE FROM macro_runs WHERE expires<=?').run(now); db.prepare('DELETE FROM macro_cooldowns WHERE next_ms<=?').run(now); }
module.exports = { init, atomic, get, list, put, remove, cleanup };

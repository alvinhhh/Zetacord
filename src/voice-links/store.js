'use strict';
const initialized = new WeakSet(), runtimes = new WeakMap();
function init(db) {
  if (initialized.has(db)) return;
  db.exec(`CREATE TABLE IF NOT EXISTS voice_text_links (
    guild_id TEXT NOT NULL, voice_id TEXT NOT NULL, text_id TEXT NOT NULL, actor_id TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1, last_error TEXT,
    PRIMARY KEY(guild_id,voice_id), UNIQUE(guild_id,text_id));
    CREATE TABLE IF NOT EXISTS voice_text_access (
    guild_id TEXT NOT NULL, voice_id TEXT NOT NULL, text_id TEXT NOT NULL, user_id TEXT NOT NULL,
    existed INTEGER NOT NULL, before_allow TEXT NOT NULL, before_deny TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'pending', last_error TEXT,
    PRIMARY KEY(guild_id,text_id,user_id));`);
  initialized.add(db);
}
function state(db) {
  init(db);
  if (!runtimes.has(db)) runtimes.set(db, { running: null, dirty: false });
  return runtimes.get(db);
}
function store(db) {
  init(db);
  return {
    links(guild) { return db.prepare('SELECT * FROM voice_text_links WHERE guild_id=? ORDER BY voice_id').all(guild); },
    link(guild, voice) { return db.prepare('SELECT * FROM voice_text_links WHERE guild_id=? AND voice_id=?').get(guild, voice); },
    access(guild) { return db.prepare('SELECT * FROM voice_text_access WHERE guild_id=? ORDER BY text_id,user_id').all(guild); },
    entry(guild, text, user) { return db.prepare('SELECT * FROM voice_text_access WHERE guild_id=? AND text_id=? AND user_id=?').get(guild, text, user); },
    forget(row) { db.prepare('DELETE FROM voice_text_access WHERE guild_id=? AND text_id=? AND user_id=?').run(row.guild_id, row.text_id, row.user_id); },
    error(table, row, error) {
      const text = error.expose ? error.message : `Discord action failed (${/^\d{1,8}$/.test(String(error.code ?? '')) ? error.code : 'unknown'}).`;
      if (table === 'link') db.prepare('UPDATE voice_text_links SET last_error=? WHERE guild_id=? AND voice_id=?').run(text.slice(0, 200), row.guild_id, row.voice_id);
      else db.prepare('UPDATE voice_text_access SET last_error=? WHERE guild_id=? AND text_id=? AND user_id=?').run(text.slice(0, 200), row.guild_id, row.text_id, row.user_id);
    },
    active(row) { db.prepare("UPDATE voice_text_access SET state='active',last_error=NULL WHERE guild_id=? AND text_id=? AND user_id=?").run(row.guild_id, row.text_id, row.user_id); },
    restoring(row) { db.prepare("UPDATE voice_text_access SET state='restore' WHERE guild_id=? AND text_id=? AND user_id=?").run(row.guild_id, row.text_id, row.user_id); },
    capture(link, user, overwrite) {
      db.prepare(`INSERT OR IGNORE INTO voice_text_access(guild_id,voice_id,text_id,user_id,existed,before_allow,before_deny)
        VALUES(?,?,?,?,?,?,?)`).run(link.guild_id, link.voice_id, link.text_id, user, Number(Boolean(overwrite)), String(overwrite?.allow.bitfield ?? 0n), String(overwrite?.deny.bitfield ?? 0n));
      return this.entry(link.guild_id, link.text_id, user);
    },
  };
}
module.exports = { init, state, store };

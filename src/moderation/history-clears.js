'use strict';
const { ModerationError } = require('./core');
const { when } = require('../administration/display');

function init(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS moderation_history_clears (
    guild TEXT NOT NULL, member TEXT NOT NULL, request TEXT NOT NULL, moderator TEXT NOT NULL,
    requested_at INTEGER NOT NULL, removed INTEGER, PRIMARY KEY(guild, request));
    CREATE INDEX IF NOT EXISTS moderation_history_clears_member ON moderation_history_clears(guild,member,requested_at)`);
}

async function clear(db, store, guild, member, actor, request) {
  // Persist who requested deletion before Mongo can remove any case. A missing count means unknown.
  db.prepare('INSERT INTO moderation_history_clears(guild,member,request,moderator,requested_at) VALUES(?,?,?,?,?)')
    .run(guild, member, request, actor, Date.now());
  let count;
  try { count = await store.clearHistory(guild, member); }
  catch { throw new ModerationError('The history clear was requested. Its outcome could not be confirmed. Check /history before retrying.'); }
  try { db.prepare('UPDATE moderation_history_clears SET removed=? WHERE guild=? AND request=?').run(count, guild, request); }
  catch { throw new ModerationError(`Deleted ${count} history records. The clear request was saved, but its final count could not be recorded.`); }
  return count;
}

function latest(db, guild, member) {
  const row = db?.prepare(`SELECT moderator, requested_at, removed FROM moderation_history_clears
    WHERE guild=? AND member=? ORDER BY requested_at DESC, rowid DESC LIMIT 1`).get(guild, member);
  if (!row) return '';
  const result = row.removed === null ? 'outcome unconfirmed' : `${row.removed} removed`;
  return `Latest history clear · ${result} · <@${row.moderator}> · ${when(row.requested_at)}`;
}
module.exports = { init, clear, latest };

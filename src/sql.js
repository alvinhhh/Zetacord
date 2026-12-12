'use strict';

// Only share fixed, synchronous statements. Callers finish get/all/run before
// returning and don't change bindings, result modes or hold iterators open.
const connections = new WeakMap();
function state(db) {
  let entry = connections.get(db);
  if (!entry) {
    entry = { statements: new Map(), watched: new Set() };
    connections.set(db, entry);
  }
  return entry;
}

function statement(db, sql) {
  const { statements } = state(db);
  let query = statements.get(sql);
  if (!query) {
    query = db.prepare(sql);
    if (statements.size >= 64) statements.delete(statements.keys().next().value);
    statements.set(sql, query);
  }
  return query;
}

// Changing a setting is rare. A trigger makes its snapshot invalid in the
// same transaction, even for imports or changes from another connection.
// Random tokens avoid reusing a revision seen inside a rolled-back savepoint.
function revision(db, table) {
  const { watched } = state(db);
  if (!watched.has(table)) {
    if (!/^[a-z][a-z0-9_]*$/.test(table)) throw new TypeError('Invalid table name');
    db.exec(`CREATE TABLE IF NOT EXISTS zeta_revisions (
      name TEXT PRIMARY KEY, token TEXT NOT NULL
    ) WITHOUT ROWID;
    INSERT OR IGNORE INTO zeta_revisions VALUES('${table}', hex(randomblob(16)));
    ${['INSERT', 'UPDATE', 'DELETE'].map(action => `
      CREATE TRIGGER IF NOT EXISTS zeta_watch_${table}_${action}
      AFTER ${action} ON ${table} BEGIN
        INSERT INTO zeta_revisions(name,token) VALUES('${table}', hex(randomblob(16)))
          ON CONFLICT(name) DO UPDATE SET token=excluded.token;
      END;`).join('')}`);
    if (!db.isTransaction) watched.add(table);
  }
  return statement(db, 'SELECT token FROM zeta_revisions WHERE name=?').get(table)?.token ?? '';
}

// Zetacord runs one guild per instance. Retain only the last guild's decoded
// settings, never a decision about a member, role, channel or cooldown.
function snapshot(table, load) {
  const snapshots = new WeakMap();
  return (db, guild) => {
    const tag = revision(db, table);
    const cached = snapshots.get(db);
    if (cached?.guild === guild && cached?.tag === tag) return cached.value;
    const value = load(db, guild);
    snapshots.set(db, { guild, tag, value });
    return value;
  };
}

module.exports = { statement, revision, snapshot };

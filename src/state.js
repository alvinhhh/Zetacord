const { DatabaseSync } = require('node:sqlite');
const path = require('node:path');

function stateFile() { return process.env.ZETACORD_STATE_FILE || path.join(__dirname, '../storage/zetacord.sqlite'); }

function openState(features, filename = stateFile()) {
  const db = new DatabaseSync(filename);
  try {
    // Most transactions update a handful of small rows. Set the page
    // size before first use. Existing databases retain their on-disk layout.
    if (db.prepare('PRAGMA page_count').get().page_count === 0)
      db.exec('PRAGMA page_size = 1024');
    db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE',
    );
    for (const feature of features) feature.init?.(db);
    db.exec('COMMIT');
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
module.exports = { openState, stateFile };

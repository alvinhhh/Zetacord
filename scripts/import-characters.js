const fs = require('node:fs');
const {stateFile}=require('../src/state');
const { DatabaseSync } = require('node:sqlite');
const { init, atomic } = require('../src/collection');
const { loadConfig } = require('../src/config');

function importCharacters(db, guild, rows, dry = false) {
  if (!Array.isArray(rows) || rows.length < 1 || rows.length > 50000)
    throw Error('Use a JSON array of 1–50,000 characters.');
  const result = { added: 0, existing: 0 };
  const dryRun = Symbol('preview');
  try {
    atomic(db, () => {
      init(db);
      const find = db.prepare("SELECT * FROM cards WHERE guild IN ('',?) AND id=?");
      const add = db.prepare('INSERT INTO cards VALUES(?,?,?,?,?)');

      for (const [i, row] of rows.entries()) {
        if (
          !row ||
          !/^[a-z0-9_-]{1,32}$/.test(row.id ?? '') ||
          typeof row.id !== 'string' ||
          typeof row.name !== 'string' ||
          !row.name.trim() ||
          row.name.length > 64 ||
          typeof row.series !== 'string' ||
          !row.series.trim() ||
          row.series.length > 64 ||
          !['anime', 'game'].includes(row.pool)
        )
          throw Error('Invalid character at row ' + (i + 1) + '.');
        const old = find.get(guild, row.id);
        if (old) {
          if (old.name !== row.name || old.series !== row.series || old.pool !== row.pool)
            throw Error('Conflicting character ID at row ' + (i + 1) + ': ' + row.id);
          result.existing++;
        } else {
          add.run(guild, row.id, row.name, row.series, row.pool);
          result.added++;
        }
      }
      if (dry) throw dryRun;
    });
  } catch (e) {
    if (e !== dryRun) throw e;
  }
  return result;
}

function main() {
  const args = process.argv.slice(2),
    filename = args.find((a) => !a.startsWith('--')),
    dry = args.includes('--dry-run');
  if (!filename) throw Error('Pass a character JSON file and optionally --dry-run.');
  const guild = loadConfig().server.id;
  if (!guild) throw Error('Set DISCORD_GUILD_ID or server.id.');
  if (fs.statSync(filename).size > 16 * 1024 * 1024) throw Error('Input file exceeds 16 MiB.');
  const rows = JSON.parse(fs.readFileSync(filename, 'utf8'));
  const state = stateFile();
  const db = new DatabaseSync(dry && !fs.existsSync(state) ? ':memory:' : state);
  try {
    db.exec('PRAGMA busy_timeout=5000');
    const result = importCharacters(db, guild, rows, dry);
    console.log(
      (dry ? 'Would add ' : 'Added ') +
        result.added +
        ' characters. ' +
        result.existing +
        ' already present.',
    );
  } finally {
    db.close();
  }
}
if (require.main === module) {
  try {
    main();
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
module.exports = { importCharacters };

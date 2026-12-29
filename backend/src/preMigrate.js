// Run before `prisma migrate deploy` (Docker, .deb, CasaOS): copies the database
// aside when an upgrade is about to change it. A fresh install has nothing to copy.
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { listMigrations, appliedMigrations } = require('./desktop/migrate');

const KEEP = 3;
const PREFIX = 'pos-pre-migration-';

function backupBeforeMigrate({ dbFile, migrationsDir, now = new Date() }) {
  if (!fs.existsSync(dbFile)) return null;
  const db = new Database(dbFile);
  try {
    const applied = new Set(appliedMigrations(db).map((m) => m.name));
    if (applied.size === 0 || listMigrations(migrationsDir).every((m) => applied.has(m.name))) return null;
    const dir = path.join(path.dirname(dbFile), 'backups');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${PREFIX}${now.toISOString().replace(/[:.]/g, '-')}.db`);
    db.prepare('VACUUM INTO ?').run(file);
    for (const old of fs.readdirSync(dir).filter((f) => f.startsWith(PREFIX)).sort().slice(0, -KEEP)) fs.unlinkSync(path.join(dir, old));
    return file;
  } finally {
    db.close();
  }
}

if (require.main === module) {
  const url = process.env.DATABASE_URL || 'file:./data/pos.db';
  const made = backupBeforeMigrate({ dbFile: path.resolve(url.replace(/^file:/, '')), migrationsDir: path.join(__dirname, '..', 'prisma', 'migrations') });
  if (made) console.log(`Database backed up before upgrade: ${made}`);
}

module.exports = { backupBeforeMigrate };

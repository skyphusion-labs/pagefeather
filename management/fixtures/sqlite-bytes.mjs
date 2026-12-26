// Test support, not shipped: a whole SQLite database as bytes and back. serialize() and deserialize() are
// not used: Node 22 has no serialize(), and Deno on Linux ended with a segmentation fault in a test that used both.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

function inFile(use) {
  const directory = mkdtempSync(join(tmpdir(), 'pf-bytes-'));
  try { return use(join(directory, 'all.db')); } finally { rmSync(directory, { recursive: true }); }
}
export const bytesOf = db => inFile(path => {
  db.exec(`VACUUM INTO '${path.replaceAll("'", "''")}'`);
  return readFileSync(path);
});
// A new database in memory with the objects and rows of the file.
export const databaseOf = bytes => inFile(path => {
  writeFileSync(path, bytes);
  const from = new DatabaseSync(path), db = new DatabaseSync(':memory:');
  try {
    db.exec('PRAGMA foreign_keys = OFF');
    const objects = from.prepare("SELECT type, name, sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid").all();
    for (const { type, name, sql } of objects) {
      if (type !== 'table') continue;
      db.exec(sql);
      const rows = from.prepare(`SELECT * FROM "${name}"`).all();
      if (!rows.length) continue;
      const columns = Object.keys(rows[0]);
      const insert = db.prepare(`INSERT INTO "${name}" (${columns.map(column => `"${column}"`)}) VALUES (${columns.map(() => '?')})`);
      for (const row of rows) insert.run(...Object.values(row));
    }
    for (const { type, sql } of objects) if (type !== 'table') db.exec(sql);
    db.exec('PRAGMA foreign_keys = ON');
  } finally { from.close(); }
  return db;
});

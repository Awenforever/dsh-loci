/**
 * Empty the memory store, keeping the schema.
 *
 * Approved as "全部清空重来" (2026-11-18). The corpus being removed was a quote book with no evidence anchor:
 * 49% restatements of UI requirements, 8% lessons, one record of a decision, and six entries that were the
 * plugin's own index lines recorded as memories. It cannot be repaired in place because the defect is in what
 * was chosen to be written, not in how it was stored.
 *
 * A snapshot exists and is verified (`snapshots/snapshot-2026-11-18T07-12-36-953Z`, integrity ok), so this is
 * reversible by restoring memory.db from it.
 *
 * The μ clock is reset too. Keeping it would carry a "your memory is 135 μ old" into a store that is zero
 * seconds old, which is a claim about a history that no longer exists.
 *
 * Run with --apply; without it, prints what would be removed.
 */
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const apply = process.argv.includes('--apply');
const root = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci');
const file = join(root, 'memory.db');

if (!existsSync(file)) {
  console.error(`no store at ${file}`);
  process.exit(2);
}

const db = new DatabaseSync(file);

const TABLES = [
  'memory_entity',
  'memory_edge',
  'memory_usage',
  'memory_head',
  'embedding',
  'entity',
  'memory',
  'mu_event',
];

const before = {};
for (const table of TABLES) {
  try {
    before[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  } catch {
    before[table] = null;
  }
}
const muBefore = Number(db.prepare("SELECT value FROM meta WHERE key = 'mu_now'").get()?.value ?? 0);

console.log('would remove:');
for (const [table, count] of Object.entries(before)) {
  if (count !== null && count > 0) console.log(`  ${table.padEnd(16)} ${count}`);
}
console.log(`  μ ${muBefore.toFixed(1)} → 0`);

if (!apply) {
  console.log('\ndry run. Re-run with --apply to empty the store.');
  db.close();
  process.exit(0);
}

// A file copy next to the store, in addition to the snapshot: cheap, and it makes "undo this one command"
// possible without going through the snapshot restore procedure.
const backup = join(root, `memory.db.pre-reset-${new Date().toISOString().replace(/[:.]/g, '-')}`);
copyFileSync(file, backup);
console.log(`\nbackup: ${backup}`);

db.exec('BEGIN IMMEDIATE');
try {
  for (const table of TABLES) {
    try {
      db.prepare(`DELETE FROM ${table}`).run();
    } catch {
      // A table that does not exist in this schema version needs no clearing.
    }
  }
  // Rebuild the full-text index from the now-empty source.
  try {
    db.prepare("INSERT INTO memory_fts (memory_fts) VALUES ('rebuild')").run();
  } catch {
    // Older schemas may not expose the rebuild command.
  }
  db.prepare("UPDATE meta SET value = '0' WHERE key = 'mu_now'").run();
  db.prepare("DELETE FROM meta WHERE key LIKE 'axis_migrated%' OR key LIKE 'mu_rescaled%'").run();
  db.exec('COMMIT');
} catch (error) {
  db.exec('ROLLBACK');
  throw error;
}

const after = {};
for (const table of TABLES) {
  try {
    after[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  } catch {
    after[table] = null;
  }
}
const muAfter = Number(db.prepare("SELECT value FROM meta WHERE key = 'mu_now'").get()?.value ?? 0);
const integrity = db.prepare('PRAGMA integrity_check').get().integrity_check;
const schema = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;

console.log('\nafter:');
for (const [table, count] of Object.entries(after)) console.log(`  ${table.padEnd(16)} ${count}`);
console.log(`  μ ${muAfter.toFixed(1)}`);
console.log(`  schema v${schema} · integrity ${integrity}`);
console.log(Object.values(after).every((count) => count === null || count === 0) ? '\nPASS — the store is empty' : '\nCHECK — rows remain');
db.close();

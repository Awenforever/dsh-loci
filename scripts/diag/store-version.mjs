// Verify the runtime audit's central claim: the real store is already migrated, so "first enable = a migration" is false.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const path = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'memory.db');
const db = new DatabaseSync(path, { readOnly: true });

console.log('real store:', path);
console.log('  PRAGMA user_version:', db.prepare('PRAGMA user_version').get().user_version);
const meta = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
console.log('  meta.schema_version:', meta?.value);
console.log('  memory rows:', db.prepare('SELECT COUNT(*) AS n FROM memory').get().n);
console.log('  memory_head rows:', db.prepare('SELECT COUNT(*) AS n FROM memory_head').get().n);

const columns = db.prepare('PRAGMA table_info(memory)').all().map((row) => row.name);
for (const name of ['hit_sessions', 'source_session_title', 'class', 'mu_processed', 'compact_level']) {
  console.log(`  column ${name}:`, columns.includes(name));
}
db.close();

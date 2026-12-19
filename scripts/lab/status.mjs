import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { existsSync, statSync } from 'node:fs';
import { detectInstructionLike } from '../../src/host/inject/sanitize.js';

const dbPath = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'memory.db');
if (!existsSync(dbPath)) {
  console.log(`  no store at ${dbPath}`);
  process.exit(0);
}

const db = new DatabaseSync(dbPath, { readOnly: true });
const version = db.prepare('PRAGMA user_version').get().user_version;
const rows = db
  .prepare("SELECT id, class, title, body, flags, recorded_at, status FROM memory WHERE status = 'active' AND valid_to IS NULL")
  .all();

console.log(`  store    : ${dbPath}`);
console.log(`  size     : ${(statSync(dbPath).size / 1024).toFixed(0)} KB · modified ${statSync(dbPath).mtime.toISOString()}`);
console.log(`  schema   : v${version}`);
console.log(`  active   : ${rows.length}`);

if (rows.length === 0) {
  console.log('\n  The plugin was enabled at ~08:17 today. Zero rows means no session has called loci_record since.');
  console.log('  Memories only appear when the model decides something is worth recording — the protocol fires on a');
  console.log('  failure, a constraint, a repeatable procedure, or a recall. A quiet two hours produces nothing.');
  db.close();
  process.exit(0);
}

const byClass = {};
let flagged = 0;
let freshFlagged = 0;
let drifted = 0;
for (const row of rows) {
  byClass[row.class] = (byClass[row.class] ?? 0) + 1;
  const flags = JSON.parse(row.flags ?? '[]');
  if (flags.includes('instruction-like') || flags.includes('index-echo')) flagged += 1;
  // Same text the quarantine path scores at write time (sanitize.js: title + body); title-only missed body drift.
  const fresh = detectInstructionLike(`${row.title ?? ''}\n${row.body ?? ''}`);
  if (fresh) freshFlagged += 1;
  if (fresh !== (flags.includes('instruction-like') || flags.includes('index-echo'))) drifted += 1;
}

console.log(`  by class : ${Object.entries(byClass).map(([k, v]) => `${k} ${v}`).join(' · ')}`);
console.log(`  flagged  : ${flagged} withheld by the quarantine gate`);
console.log(`  fresh flagged: ${freshFlagged} row(s) the current detector would withhold (title+body)`);
console.log(`  flag drift: ${drifted} row(s) where a fresh detector run on title+body disagrees with the stored flag`);

const times = rows.map((r) => r.recorded_at).filter((t) => t !== null).sort((a, b) => a - b);
if (times.length > 0) {
  const fmt = (ms) => new Date(Number(ms)).toLocaleString('sv-SE', { timeZone: 'Asia/Shanghai' });
  console.log(`  first    : ${fmt(times[0])}`);
  console.log(`  last     : ${fmt(times[times.length - 1])}`);
}

console.log('\n  newest 8:');
for (const row of rows.slice(-8)) {
  console.log(`    ${row.class.padEnd(9)} · ${String(row.title).replace(/\s+/g, ' ').slice(0, 62)}`);
}
db.close();

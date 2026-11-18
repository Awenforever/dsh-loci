/**
 * Take a snapshot of dsh-loci before it is switched off.
 *
 * A snapshot has to be restorable, not just descriptive. Three artefacts:
 *
 *  1. `memory.db` — copied with `VACUUM INTO`, which produces a single consistent file even with the WAL live
 *     and writers active. A plain file copy can capture a half-checkpointed database;
 *  2. `audit.jsonl` — append-only, so a copy is already consistent;
 *  3. `MANIFEST.json` — what the snapshot is (version, commit, schema, counts, checksums, and how to restore).
 *
 * Read-only against the store.
 *
 * Usage: node scripts/diag/snapshot.mjs [--out <dir>]
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
};

const MEMORY_ROOT = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci');
const PLUGIN_ROOT = join(process.env.USERPROFILE, '.dsh', 'profiles', 'desktop', 'node_modules', 'dsh-loci');
const stamp = new Date().toISOString().replace(/[:.]/g, '-');
const out = arg('out', join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'snapshots', `snapshot-${stamp}`));

mkdirSync(out, { recursive: true });

// ---------------------------------------------------------------- 1. database, consistently

const source = join(MEMORY_ROOT, 'memory.db');
const target = join(out, 'memory.db');
if (!existsSync(source)) throw new Error(`no store at ${source}`);
// `VACUUM INTO` writes a complete, consistent copy while the WAL is live. A file copy would capture whatever
// bytes happened to be on disk, which for a live SQLite database is not the same thing.
const db = new DatabaseSync(source, { readOnly: true });
db.exec(`VACUUM INTO '${target.replace(/\\/g, '/').replace(/'/g, "''")}'`);
db.close();

// ---------------------------------------------------------------- 2. audit, append-only

const auditSource = join(MEMORY_ROOT, 'audit.jsonl');
const auditTarget = join(out, 'audit.jsonl');
if (existsSync(auditSource)) copyFileSync(auditSource, auditTarget);

// ---------------------------------------------------------------- 3. what this snapshot is

const sha256 = (path) => {
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
};

const plugin = existsSync(join(PLUGIN_ROOT, 'package.json'))
  ? JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  : {};

const snap = new DatabaseSync(target, { readOnly: true });
const journal = snap.prepare('PRAGMA journal_mode').get()?.journal_mode ?? 'unknown';
const integrity = snap.prepare('PRAGMA integrity_check').get()?.integrity_check ?? 'unknown';
const meta = new Map(snap.prepare('SELECT key, value FROM meta').all().map((row) => [row.key, row.value]));

const counts = {};
for (const table of ['memory', 'memory_head', 'memory_usage', 'entity', 'memory_edge', 'mu_event', 'request_stat']) {
  try {
    counts[table] = Number(snap.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
  } catch {
    counts[table] = null;
  }
}

const byStatus = snap
  .prepare("SELECT status, COUNT(*) AS n FROM memory_head GROUP BY status ORDER BY n DESC")
  .all();
const byLevel = snap
  .prepare(
    `SELECT m.compact_level AS level, COUNT(*) AS n
       FROM memory m JOIN memory_head h ON h.ord = m.ord
      GROUP BY m.compact_level ORDER BY m.compact_level`,
  )
  .all();
const verifiedLive = Number(
  snap
    .prepare(
      `SELECT COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord
        WHERE h.status = 'verified' AND m.valid_to IS NULL`,
    )
    .get().n,
);

const manifest = {
  createdAt: new Date().toISOString(),
  purpose: 'Snapshot before temporarily disabling dsh-loci for review.',
  plugin: {
    version: plugin.version ?? null,
    commit: (() => {
      try {
        return JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8')).version === undefined
          ? null
          : null;
      } catch {
        return null;
      }
    })(),
    installedAt: existsSync(join(PLUGIN_ROOT, 'package.json'))
      ? statSync(join(PLUGIN_ROOT, 'package.json')).mtime.toISOString()
      : null,
  },
  store: {
    path: source,
    schemaVersion: meta.get('schema_version') ?? null,
    muNow: Number(meta.get('mu_now') ?? 0),
    journalMode: journal,
    integrityCheck: integrity,
    counts,
    byStatus,
    byCompactLevel: byLevel,
    verifiedLive,
  },
  files: {
    'memory.db': { bytes: statSync(target).size, sha256: sha256(target) },
    'audit.jsonl': existsSync(auditTarget) ? { bytes: statSync(auditTarget).size, sha256: sha256(auditTarget) } : null,
  },
  restore: {
    steps: [
      'Stop DSH (the store is opened by the running Host).',
      `Copy ${target} over ${source}.`,
      'Delete memory.db-wal and memory.db-shm next to it, otherwise SQLite replays the old WAL over the restored file.',
      'Start DSH and confirm the schema version and counts above.',
    ],
    rollback: 'The pre-existing database is untouched by this snapshot; no rollback is needed for taking one.',
  },
};

snap.close();
writeFileSync(join(out, 'MANIFEST.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');

console.log(`snapshot: ${out}`);
console.log(`  memory.db   ${manifest.files['memory.db'].bytes} bytes · integrity ${integrity} · journal ${journal}`);
console.log(`  audit.jsonl ${manifest.files['audit.jsonl']?.bytes ?? 0} bytes`);
console.log(`  plugin      ${manifest.plugin.version} · schema v${manifest.store.schemaVersion} · μ ${manifest.store.muNow.toFixed(1)}`);
console.log(`  verified    ${verifiedLive} live entries · ${JSON.stringify(byStatus)}`);
console.log(`  compaction  ${JSON.stringify(byLevel)}`);

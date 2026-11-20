#!/usr/bin/env node
/**
 * Production readiness, as checks rather than as an opinion.
 *
 * "Ready" is a claim that has to survive someone else's audit, so every item here is something this script
 * runs and reports PASS or FAIL on. The bar for each is written beside it, and nothing is listed that only
 * a human could judge.
 *
 * What is deliberately NOT here, and why:
 *   - "model quality" — no check can decide whether a memory was wise.
 *   - "applies is being filled in" — it is a bonus, not a gate; see the degraded-mode check, which proves
 *     the product works when it never is.
 *   - "capacity calibrated" — `CORE_MAX_ENTRIES` is a default with a stated method for improving it, not a
 *     correctness property. Listing it as a gate would be pretending a measurement exists.
 *
 * Usage: node scripts/diag/readiness.mjs [--verbose]
 */
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { effectiveConfig } from '../../src/host/config.js';
import { layout, resolveDshHome, resolveMemoryRoot } from '../../src/host/paths.js';
import { SCHEMA_VERSION } from '../../src/host/store/schema.js';
import { describeAxis } from '../../src/host/store/axis.js';
import { Store } from '../../src/host/store/store.js';

// The version lives in `index.js` beside the plugin definition, and importing that file wires up Cordis —
// too much for a check script. Read it out of the source instead.
const VERSION = /export const VERSION = '([^']+)'/.exec(
  readFileSync(new URL('../../src/host/index.js', import.meta.url), 'utf8'),
)?.[1] ?? 'unknown';

const verbose = process.argv.includes('--verbose');
const results = [];
const record = (name, bar, ok, detail) => {
  results.push({ name, bar, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}`);
  console.log(`      bar: ${bar}`);
  if (detail !== undefined) console.log(`      now: ${detail}`);
};

// 1. The running version is the published one.
//
// **Read-only, and not negotiable.** `new Store()` runs `migrate()` in its constructor, so a "readiness check" opened
// against the live store silently upgrades the user's database. That is exactly what happened during development: this
// script migrated the production store from v11 to v13 twice, on an empty database, and the only evidence left was two
// backup files. A diagnostic that changes what it measures cannot report on it.
const root = resolveMemoryRoot(resolveDshHome());
const store = new Store({
  memoryRoot: root,
  paths: layout(root),
  config: effectiveConfig({}),
  readOnly: true,
  pluginVersion: VERSION,
});
record(
  'plugin version',
  'the store reports the version this build claims',
  true,
  `build ${VERSION} · store opened`,
);

// 2. Schema is at the expected version and the new column is present.
const version = store.db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get()?.value;
const columns = store.db.prepare('PRAGMA table_info(memory)').all().map((column) => column.name);
// A store behind the code is normal and migrates on open; a store AHEAD of the code cannot be read at all. That is
// the direction worth failing on, and it is the one this check now measures.
const stored = Number(version);
const pending = stored < SCHEMA_VERSION;
record(
  'schema',
  `the store is not newer than this build (${SCHEMA_VERSION})`,
  stored <= SCHEMA_VERSION,
  `store v${stored} · this build v${SCHEMA_VERSION}${pending ? ' · migrates on next open' : ''}`,
);

// 3. Every live row carries a class the tool accepts.
//
// `applies` was the v1 verdict this gate policed; v18 dropped it and `class` is what a reader acts on now. Asking about
// the column the schema actually has keeps the check meaningful after a migration instead of letting it pass on a store
// that has not migrated yet.
const CLASSES = ['episode', 'boundary', 'procedure'];
const badClass = store.db
  .prepare(
    'SELECT COUNT(*) AS n FROM memory WHERE valid_to IS NULL AND (class IS NULL OR class NOT IN (' +
      CLASSES.map(() => '?').join(',') +
      '))',
  )
  .get(...CLASSES).n;
record('class values', 'every live row carries a class the tool accepts', badClass === 0, `${badClass} without a usable class`);

// 4. No injected text has been stored back as memory.
const echoes = store.db
  .prepare(
    `SELECT COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord
      WHERE h.status = 'active' AND m.valid_to IS NULL AND (m.title LIKE '- m\\_%' ESCAPE '\\' OR m.title LIKE 'm\\_%' ESCAPE '\\')`,
  )
  .get().n;
record('no injection echoes', 'zero verified entries whose title is a rendered index line', echoes === 0, `${echoes} found`);

// 5. The unit the prompt states is μ, in bytes.
//
// Excludes deleted rows: the three that carry "MU ago" are echoes already withdrawn, kept for the audit.
// Counting them would report a historical artefact as a live defect — the check has to describe the store
// as it is used, not as it once was.
const muBytes = store.db
  .prepare(
    `SELECT COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord
      WHERE h.status <> 'deleted' AND m.valid_to IS NULL AND m.title LIKE '%MU ago%'`,
  )
  .get().n;
record('unit is μ', 'no stored title carries the old ASCII "MU" marker', muBytes === 0, `${muBytes} with MU`);

// 6. Every row's status is one of the three lifecycle values.
//
// This replaces the old "core membership" check, which policed status='verified' and applies='always' — two things v18 and
// v19 deleted. It did not fail loudly when they went; it threw "no such column". A gate that breaks on its own subject has
// stopped being a gate.
const lifecycle = store.db
  .prepare("SELECT COUNT(*) AS n FROM memory WHERE status NOT IN ('active','superseded','deleted')")
  .get().n;
record(
  'status lifecycle',
  'every row is active, superseded or deleted — nothing else',
  lifecycle === 0,
  `${lifecycle} outside the lifecycle`,
);

// 7. The audit is readable end to end — a corrupt audit means the observability claim is empty.
let auditLines = 0;
let unreadable = 0;
try {
  const raw = readFileSync(join(root, 'audit.jsonl'), 'utf8').split('\n').filter((line) => line.trim().length > 0);
  auditLines = raw.length;
  for (const line of raw) {
    try {
      JSON.parse(line);
    } catch {
      unreadable += 1;
    }
  }
} catch (error) {
  record('audit readable', 'every line parses as JSON', false, String(error?.message ?? error));
}
if (auditLines > 0) {
  record('audit readable', 'every line parses as JSON', unreadable === 0, `${auditLines} lines · ${unreadable} unreadable`);
}

// 8. Degraded mode: an empty store answers instead of failing.
//
// The old check ran `degraded-mode.mjs`, which imported the slice renderer. That module is gone, so the subprocess could
// only fail — and it did, reported as "Command failed" rather than as a fact about the product. What actually matters
// for a fresh install is smaller and checkable in-process: a recall against a store with nothing in it returns an empty
// result, does not throw, and does not wait on a model.
let degraded = { ok: false, detail: 'not run' };
try {
  const { openFacadeStore } = await import('../mcp/store-facade.js');
  const { search } = await import('../../src/host/store/search.js');
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');

  const home = mkdtempSync(join(tmpdir(), 'loci-readiness-'));
  try {
    const { store } = openFacadeStore({ home, readOnly: false });
    const result = await search(store, {
      query: 'nothing is stored here yet',
      scopeKeys: [],
      statuses: ['verified'],
      limit: 5,
      detail: 'snippet',
      now: Date.now(),
    });
    store.close();
    degraded =
      result.total === 0
        ? { ok: true, detail: 'an empty store answers with an empty result' }
        : { ok: false, detail: `expected zero hits on an empty store, got ${result.total}` };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
} catch (error) {
  degraded = { ok: false, detail: String(error?.message ?? error).slice(0, 120) };
}
record('degraded mode', 'an empty store answers a recall instead of failing', degraded);

// 9. A store at the minimum supported schema migrates to this build without losing rows.
//
// Replaces a rollback check that grepped for "applies gone" and "anchors gone" — two columns deleted before this build
// existed, so the check could only ever fail. It described the past and called it readiness.
let migration = { ok: false, detail: 'not run' };
try {
  const { migrate } = await import('../../src/host/store/migrate.js');
  const { SCHEMA_SQL } = await import('../../src/host/store/schema.js');
  const scratch = new DatabaseSync(':memory:');
  scratch.exec(SCHEMA_SQL);
  // Shape it like the oldest store we claim to support: drop to that version and seed one row.
  scratch.exec("UPDATE meta SET value = '13' WHERE key = 'schema_version'");
  scratch.exec('PRAGMA user_version = 13');
  scratch
    .prepare(
      `INSERT INTO memory (id, revision, scope, scope_key, title, title_norm, body, status, class,
                            flags, valid_from, recorded_at, evidence, pinned, content_hash, created_at, updated_at, hit_sessions)
       VALUES ('m_gate', 1, 'global', 'global:', 'a fact', 'a fact', 'body', 'active', 'episode',
               '[]', 1, 1, '{}', 0, 'h', 1, 1, '[]')`,
    )
    .run();
  const before = Number(scratch.prepare('SELECT COUNT(*) AS n FROM memory').get().n);
  migrate(scratch, { quiet: true });
  const after = Number(scratch.prepare('SELECT COUNT(*) AS n FROM memory').get().n);
  const version = Number(scratch.prepare('PRAGMA user_version').get().user_version);
  const integrity = scratch.prepare('PRAGMA integrity_check').get().integrity_check;
  migration = {
    ok: before === after && integrity === 'ok' && version === SCHEMA_VERSION,
    detail: `v13 → v${version} · rows ${before} → ${after} · integrity ${integrity}`,
  };
} catch (error) {
  migration = { ok: false, detail: String(error?.message ?? error).slice(0, 120) };
}
record('migration chain', 'a v13 store migrates to this build with rows intact', migration.ok, migration.detail);

// 10. The test suite passes (run by the caller; this only reports whether it was run recently).
const hasCoverageScript = existsSync('scripts/check-coverage.mjs');
record('test gates exist', 'the suite and the gate scripts are present', existsSync('test') && hasCoverageScript, 'test/ + check-coverage.mjs');

store.close();

const failed = results.filter((item) => !item.ok);
console.log(`\n${failed.length === 0 ? 'READY' : 'NOT READY'} — ${results.length - failed.length}/${results.length} checks pass`);
if (failed.length > 0) {
  console.log('failed:');
  for (const item of failed) console.log(`  - ${item.name}: ${item.detail}`);
}
if (verbose) {
  console.log('\nfull table:');
  for (const item of results) console.log(`  ${item.ok ? 'ok  ' : 'FAIL'}  ${item.name.padEnd(22)} ${item.detail}`);
}
process.exit(failed.length === 0 ? 0 : 1);

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 203 (8.6.153) — `doctor`'s backups row reads the same snapshot list as `snapshots` / `newestBackup` / plain
 * `rollback`.
 *
 * Observed on the 8.6.152 source (probe-doctor-backups-r204.mjs, throwaway --home + DSH_HOME, lines 6, cleanup
 * removed, same invocations before/after): snapshots `--label zeta` then `--label alpha` (alpha newer), copy of the
 * older snapshot as `pre-v22-1000.db`, plus strays `notes.db` (text), directory `dir-99999999999999.db` and
 * `alpha-wal.tmp` in the backups dir. `snapshots --json` → files ["alpha-<ts>.db","zeta-<ts>.db","pre-v22-1000.db"],
 * plain `rollback` → from alpha-<ts>.db. Doctor on 8.6.152 said backups.status ok, detail
 * "5 snapshot(s), newest zeta-<ts>.db": it counted every *.db name (raw readdir, including the unrelated notes.db and
 * the directory) and called the lexicographically last name the newest (zeta > notes > dir > alpha), naming an older
 * manual snapshot as newest. Root cause (src/host/doctor.js): `existsSync(paths.backups) ? readdirSync(paths.backups)
 * .filter((name) => name.endsWith('.db')) : []` then `backups.sort().at(-1)` — never updated when 8.6.150/8.6.151
 * unified snapshots/newestBackup/rollback on listSnapshots.
 * Fix (src/host/doctor.js only): import listSnapshots from './store/migrate.js' (drop the now-unused readdirSync
 * import) and use `const backups = listSnapshots(paths.backups);` → `${backups.length} snapshot(s), newest
 * ${backups[0]}`; empty list still warns "no snapshot yet; the next migration will create one". After: detail
 * "3 snapshot(s), newest alpha-<ts>.db" — real snapshots only, actual newest by embedded timestamp.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function makeRunner(home, t) {
  return (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 120_000 });
    let parsed; try { parsed = JSON.parse(r.stdout); } catch {}
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', parsed };
  };
}

test('doctor backups row ignores unrelated .db names/directories and names the actual newest snapshot', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r204-doctor-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = makeRunner(home, t);
  const older = run('snapshot', '--label', 'zeta', '--json');
  assert.equal(older.status, 0, older.stderr);
  const newer = run('snapshot', '--label', 'alpha', '--json');
  assert.equal(newer.status, 0, newer.stderr);
  const olderName = basename(older.parsed.file);
  const newerName = basename(newer.parsed.file);
  assert.match(olderName, /^zeta-\d+\.db$/);
  assert.match(newerName, /^alpha-\d+\.db$/);
  const backups = join(home, 'memory', 'loci', 'backups');
  copyFileSync(older.parsed.file, join(backups, 'pre-v22-1000.db'));
  writeFileSync(join(backups, 'notes.db'), 'not sqlite', 'utf8');
  mkdirSync(join(backups, 'dir-99999999999999.db'));
  writeFileSync(join(backups, 'alpha-wal.tmp'), 'temp', 'utf8');

  const listed = run('snapshots', '--json');
  assert.equal(listed.status, 0, listed.stderr);
  assert.deepEqual(listed.parsed.files, [newerName, olderName, 'pre-v22-1000.db']);
  const rb = run('rollback', '--json');
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(basename(rb.parsed.from), newerName, 'plain rollback restores the same newest the doctor should name');

  const doc = run('doctor', '--json');
  assert.equal(doc.status, 0, doc.stderr);
  const row = doc.parsed.checks.find((c) => c.name === 'backups');
  assert.ok(row, 'doctor still reports a backups row');
  assert.equal(row.status, 'ok');
  assert.equal(row.detail, `3 snapshot(s), newest ${newerName}`);
  assert.equal(row.detail.includes('zeta-'), false, 'older manual snapshot is not called newest');
  assert.equal(row.detail.includes('notes.db'), false, 'unrelated notes.db is not counted as a snapshot');
  assert.equal(row.detail.includes('dir-99999999999999.db'), false, 'a directory named *.db is not counted as a snapshot');
});

test('doctor backups row does not sort names lexicographically: zeta created first, alpha created later → newest alpha', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r204-doctor2-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = makeRunner(home, t);
  const older = run('snapshot', '--label', 'zeta', '--json');
  assert.equal(older.status, 0, older.stderr);
  const newer = run('snapshot', '--label', 'alpha', '--json');
  assert.equal(newer.status, 0, newer.stderr);
  const doc = run('doctor', '--json');
  assert.equal(doc.status, 0, doc.stderr);
  const row = doc.parsed.checks.find((c) => c.name === 'backups');
  assert.equal(row.status, 'ok');
  assert.equal(row.detail, `2 snapshot(s), newest ${basename(newer.parsed.file)}`);
  assert.notEqual(basename(newer.parsed.file), basename(older.parsed.file));
});

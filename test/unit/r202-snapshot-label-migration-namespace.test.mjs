import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { pruneBackups } from '../../src/host/store/migrate.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 202 (8.6.151) — a manual `snapshot --label pre-v<N>` is no longer written into the automatic migration-backup
 * namespace that `pruneBackups` trims.
 *
 * Observed on the 8.6.150 source (probe-snapshot-label-prev-r202.mjs, throwaway --home + DSH_HOME, lines 6, cleanup
 * removed, same invocations before/after): `snapshot --label pre-v22 --json` returned label pre-v22 with file
 * basename `pre-v22-<epochMs>.db`, which matches the migration-backup pattern /^pre-v\d+-\d+\.db$/ (the same as a
 * `pre-v30-1000.db` written by a real migration). In a directory holding that manual file (oldest mtime) plus six
 * migration-shaped files, `pruneBackups(dir, 5)` deleted the manual snapshot together with the oldest migration file
 * (manualSurvived=false, remaining=5: pre-v30-1001..1005). A user who happened to label a snapshot `pre-v22` could
 * therefore lose it to a later migration's pruning as if it were an old automatic backup.
 * Fix: Store.snapshot keeps its label sanitising and assertInside but, when the sanitised label is exactly
 * /^pre-v\d+$/, prefixes it with `manual-` so the file is `manual-pre-v<N>-<epochMs>.db`; that name is still listed
 * by `snapshots`, still ranked by newestEmbedded timestamp in newestBackup, and never matches pruneBackups' filter.
 * Other labels are untouched (e.g. `pre-v22-1000` was never migration-shaped). The requested label is still what
 * `snapshot --json` reports.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

test('Store.snapshot prefixes labels that would collide with the pre-v<N> migration-backup namespace; pruneBackups keeps the manual file and still trims old migration backups', (t) => {
  const { store } = openTestStore(t);
  const reserved = store.snapshot('pre-v22');
  assert.match(basename(reserved), /^manual-pre-v22-\d+\.db$/);
  assert.equal(/^pre-v\d+-\d+\.db$/.test(basename(reserved)), false, 'manual file must not match the migration-backup name');
  const otherNumbered = store.snapshot('pre-v999');
  assert.match(basename(otherNumbered), /^manual-pre-v999-\d+\.db$/);
  const notReserved = store.snapshot('pre-v22-1000');
  assert.match(basename(notReserved), /^pre-v22-1000-\d+\.db$/);
  const plain = store.snapshot('manual');
  assert.match(basename(plain), /^manual-\d+\.db$/);

  // pruning: manual file (oldest mtime) + six migration-shaped files, keep 5
  const base = mkdtempSync(join(tmpdir(), 'loci-r202-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'backups');
  mkdirSync(dir);
  const manualCopy = join(dir, basename(reserved));
  copyFileSync(reserved, manualCopy);
  const old = (Date.now() - 600_000) / 1000;
  utimesSync(manualCopy, old, old);
  for (let i = 0; i < 6; i += 1) {
    const p = join(dir, `pre-v30-${1000 + i}.db`);
    writeFileSync(p, 'x', 'utf8');
    const at = (Date.now() - 500_000 + i * 1000) / 1000;
    utimesSync(p, at, at);
  }
  pruneBackups(dir, 5);
  const left = readdirSync(dir).sort();
  assert.deepEqual(left, [basename(reserved), 'pre-v30-1001.db', 'pre-v30-1002.db', 'pre-v30-1003.db', 'pre-v30-1004.db', 'pre-v30-1005.db']);
  assert.ok(existsSync(manualCopy), 'manual snapshot survives pruning');
  assert.equal(existsSync(join(dir, 'pre-v30-1000.db')), false, 'oldest migration backup is still pruned');
  assert.equal(statSync(manualCopy).size > 0, true);
});

test('CLI snapshot --label pre-v22 writes manual-pre-v22-<ts>.db, reports label pre-v22, snapshots lists it and plain rollback restores it', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r202-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const snap = run('snapshot', '--label', 'pre-v22', '--json');
  assert.equal(snap.status, 0, snap.stderr);
  const parsed = JSON.parse(snap.stdout);
  assert.equal(parsed.label, 'pre-v22', 'requested label is still reported as given');
  assert.match(basename(parsed.file), /^manual-pre-v22-\d+\.db$/);
  const listed = JSON.parse(run('snapshots', '--json').stdout);
  assert.deepEqual(listed.files, [basename(parsed.file)]);
  const rb = run('rollback', '--json');
  assert.equal(rb.status, 0, rb.stderr);
  assert.deepEqual(JSON.parse(rb.stdout), { restored: join(home, 'memory', 'loci', 'memory.db'), from: parsed.file });
  const byName = run('rollback', '--from', basename(parsed.file), '--json');
  assert.equal(byName.status, 0, byName.stderr);
  assert.deepEqual(JSON.parse(byName.stdout), { restored: join(home, 'memory', 'loci', 'memory.db'), from: parsed.file });
  const doctor = run('doctor', '--json');
  assert.equal(doctor.status, 0, doctor.stderr);
});

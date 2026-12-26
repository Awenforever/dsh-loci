import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { newestBackup } from '../../src/host/store/migrate.js';

/**
 * Round 200 (8.6.149) — a plain `rollback` (no --from) picks the newest snapshot, manual `snapshot --label` ones
 * included, ranked by the timestamp embedded in the snapshot file name.
 *
 * Observed on the 8.6.148 source (probe-rollback-default-r200.mjs, throwaway --home + DSH_HOME, lines 12, cleanup
 * removed, same invocations before/after): fresh home + `snapshot --label manualA --json` created
 * manualA-….db and `snapshots --json` listed it, yet `rollback --json` (no --from) → exit 1
 * {"error":"no snapshot found","action":"rollback"}: newestBackup() only matched /^pre-v\d+-\d+\.db$/, the automatic
 * migration backups, so manual snapshots were invisible to the default. After copying manualA to `pre-v22-1000.db`
 * (old timestamp 1000, fresh copy mtime), `snapshot --label manualB` (newer), and `pre-v22-9999999999999.db` (newest
 * timestamp), every default rollback still restored `pre-v22-1000.db`: it sorted only by mtime, copyFileSync kept the
 * source mtime, and readdir order decided the tie. Fix: newestBackup() accepts every snapshot this plugin writes —
 * `<label>-<epochMs>.db` (manual `<label>` or auto `pre-v<N>`) — as a regular file, ranks by embedded epoch ms, then
 * mtime, then name, and ignores everything else in the backups directory.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

test('newestBackup ranks manual and migration snapshots by embedded timestamp and ignores non-snapshot entries', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-r200-unit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assert.equal(newestBackup(join(base, 'absent')), undefined, 'missing dir → undefined');
  const dir = join(base, 'backups');
  mkdirSync(dir);
  assert.equal(newestBackup(dir), undefined, 'empty dir → undefined');
  writeFileSync(join(dir, 'pre-v22-100.db'), 'old migration snapshot', 'utf8');
  writeFileSync(join(dir, 'manualA-1798312646553.db'), 'newest manual snapshot', 'utf8');
  writeFileSync(join(dir, 'notes.db'), 'not a snapshot name', 'utf8');
  writeFileSync(join(dir, 'manualA-wal.tmp'), 'x', 'utf8');
  writeFileSync(join(dir, 'no-ts.db'), 'x', 'utf8');
  writeFileSync(join(dir, 'x-123.db.bak'), 'x', 'utf8');
  mkdirSync(join(dir, 'dir-99999999999999.db'));
  assert.equal(basename(newestBackup(dir)), 'manualA-1798312646553.db', 'manual snapshot beats older migration snapshot; strays and directories ignored');
  writeFileSync(join(dir, 'pre-v22-9999999999999.db'), 'newest migration snapshot', 'utf8');
  assert.equal(basename(newestBackup(dir)), 'pre-v22-9999999999999.db', 'newest embedded timestamp wins regardless of copy mtime');
  writeFileSync(join(dir, 'zzz-9999999999999.db'), 'same timestamp, later name', 'utf8');
  assert.equal(basename(newestBackup(dir)), 'zzz-9999999999999.db', 'equal timestamps break deterministically by name');
});

test('plain rollback restores the newest manual snapshot, then the newest among manual and migration snapshots; non-snapshot files in backups do not change the choice', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r200-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const dbFile = join(home, 'memory', 'loci', 'memory.db');
  const backupsDir = join(home, 'memory', 'loci', 'backups');
  const json = (r) => { assert.equal(r.stderr, ''); return JSON.parse(r.stdout); };

  // fresh home: still no snapshot found
  const fresh = run('rollback', '--json');
  assert.equal(fresh.status, 1);
  assert.deepEqual(json(fresh), { error: 'no snapshot found', action: 'rollback' });

  // one manual snapshot: snapshots lists it and plain rollback now restores it
  const snapA = run('snapshot', '--label', 'manualA', '--json');
  assert.equal(snapA.status, 0, snapA.stderr);
  const fileA = JSON.parse(snapA.stdout).file;
  const listed = JSON.parse(run('snapshots', '--json').stdout);
  assert.ok(listed.files.includes(basename(fileA)));
  const byA = run('rollback', '--json');
  assert.equal(byA.status, 0, byA.stderr);
  assert.deepEqual(json(byA), { restored: dbFile, from: fileA });

  // an older-timestamp migration-style snapshot copied last (fresh mtime) does not beat the newer manual snapshot
  const oldPrev = join(backupsDir, 'pre-v22-1000.db');
  copyFileSync(fileA, oldPrev);
  const stillA = run('rollback', '--json');
  assert.equal(stillA.status, 0, stillA.stderr);
  assert.deepEqual(json(stillA), { restored: dbFile, from: fileA });

  // a second manual snapshot taken later becomes the default
  const snapB = run('snapshot', '--label', 'manualB', '--json');
  assert.equal(snapB.status, 0, snapB.stderr);
  const fileB = JSON.parse(snapB.stdout).file;
  const byB = run('rollback', '--json');
  assert.equal(byB.status, 0, byB.stderr);
  assert.deepEqual(json(byB), { restored: dbFile, from: fileB });

  // a migration-style snapshot with the newest embedded timestamp wins over both manual ones
  const newestPrev = join(backupsDir, 'pre-v22-9999999999999.db');
  copyFileSync(fileA, newestPrev);
  const byPrev = run('rollback', '--json');
  assert.equal(byPrev.status, 0, byPrev.stderr);
  assert.deepEqual(json(byPrev), { restored: dbFile, from: newestPrev });

  // stray non-snapshot entries (junk .db, temp file, directory with a snapshot-like name) are ignored
  writeFileSync(join(backupsDir, 'notes.db'), 'not a database\n', 'utf8');
  writeFileSync(join(backupsDir, 'manualA-wal.tmp'), 'x', 'utf8');
  mkdirSync(join(backupsDir, 'dir-99999999999999.db'), { recursive: true });
  const plain = run('rollback');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `restored ${dbFile} from ${newestPrev}\n`);
  const doctor = run('doctor', '--json');
  assert.equal(doctor.status, 0, doctor.stderr);
});

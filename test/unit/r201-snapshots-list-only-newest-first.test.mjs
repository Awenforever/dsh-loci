import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { listSnapshots, newestBackup } from '../../src/host/store/migrate.js';

/**
 * Round 201 (8.6.150) — `snapshots` lists snapshots only, newest first, one per line in plain output, and uses the
 * same candidate list as `newestBackup` (the default of a plain `rollback`).
 *
 * Observed on the 8.6.149 source (probe-snapshots-list-r201.mjs, throwaway --home + DSH_HOME, lines 7, cleanup
 * removed, same invocations before/after): after snapshot --label manualA, snapshot --label manualB, copying manualA
 * to pre-v22-1000.db and adding strays (notes.db containing text, manualA-wal.tmp, directory
 * dir-99999999999999.db), `snapshots --json` returned files
 * ["dir-99999999999999.db","manualA-<ts>.db","manualA-wal.tmp","manualB-<ts>.db","notes.db","pre-v22-1000.db"] — the
 * raw readdirSync result: a directory, a temp file and an unrelated .db listed as snapshots, in filesystem order, with
 * files[0] not even a restore candidate. And plain `snapshots` printed
 * "dir-99999999999999.db\\nmanualA-<ts>.db\\n…\\npre-v22-1000.db\n" — names joined by a literal backslash-n (the
 * source said files.join('\\n')) with only the final real newline from emit. Meanwhile the default rollback restored
 * manualB-<ts>.db, the newest real snapshot.
 * Fix: listSnapshots(dir) in migrate.js is the single candidate source (regular files named <label>-<epochMs>.db,
 * ranked by embedded timestamp desc, mtime desc, name desc); newestBackup(dir) is its first entry joined to dir;
 * cli.mjs snapshots prints listSnapshots(paths.backups) — JSON {dir, files} unchanged in shape, plain output one name
 * per line with a real newline.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

test('listSnapshots returns only snapshot-shaped regular files newest first; newestBackup is the first one', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-r201-unit-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  assert.deepEqual(listSnapshots(join(base, 'absent')), [], 'missing dir → []');
  assert.equal(newestBackup(join(base, 'absent')), undefined);
  const dir = join(base, 'backups');
  mkdirSync(dir);
  assert.deepEqual(listSnapshots(dir), [], 'empty dir → []');
  writeFileSync(join(dir, 'pre-v22-100.db'), 'old migration snapshot', 'utf8');
  writeFileSync(join(dir, 'manualA-1798312646553.db'), 'manual A', 'utf8');
  writeFileSync(join(dir, 'manualB-1798312646653.db'), 'manual B', 'utf8');
  writeFileSync(join(dir, 'notes.db'), 'not a snapshot name', 'utf8');
  writeFileSync(join(dir, 'manualA-wal.tmp'), 'x', 'utf8');
  writeFileSync(join(dir, 'no-ts.db'), 'x', 'utf8');
  writeFileSync(join(dir, 'x-123.db.bak'), 'x', 'utf8');
  mkdirSync(join(dir, 'dir-99999999999999.db'));
  assert.deepEqual(listSnapshots(dir), ['manualB-1798312646653.db', 'manualA-1798312646553.db', 'pre-v22-100.db'], 'newest first, strays and directories excluded');
  assert.equal(newestBackup(dir), join(dir, 'manualB-1798312646653.db'));
  // same-timestamp tie breaks by name descending, consistently in both functions
  writeFileSync(join(dir, 'zzz-1798312646653.db'), 'same timestamp, later name', 'utf8');
  assert.deepEqual(listSnapshots(dir).slice(0, 2), ['zzz-1798312646653.db', 'manualB-1798312646653.db']);
  assert.equal(newestBackup(dir), join(dir, 'zzz-1798312646653.db'));
});

test('snapshots CLI lists only real snapshots newest first, prints one name per line, and files[0] is what a plain rollback restores', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r201-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const backupsDir = join(home, 'memory', 'loci', 'backups');
  const dbFile = join(home, 'memory', 'loci', 'memory.db');

  // fresh home: the shape is unchanged, an empty list / "no snapshots"
  const freshJson = run('snapshots', '--json');
  assert.equal(freshJson.status, 0, freshJson.stderr);
  assert.deepEqual(JSON.parse(freshJson.stdout), { dir: backupsDir, files: [] });
  const freshPlain = run('snapshots');
  assert.equal(freshPlain.status, 0, freshPlain.stderr);
  assert.equal(freshPlain.stdout, 'no snapshots\n');

  const snapA = run('snapshot', '--label', 'manualA', '--json');
  const snapB = run('snapshot', '--label', 'manualB', '--json');
  assert.equal(snapA.status, 0, snapA.stderr);
  assert.equal(snapB.status, 0, snapB.stderr);
  const fileA = JSON.parse(snapA.stdout).file;
  const fileB = JSON.parse(snapB.stdout).file;
  const nameA = basename(fileA);
  const nameB = basename(fileB);
  copyFileSync(fileA, join(backupsDir, 'pre-v22-1000.db'));
  writeFileSync(join(backupsDir, 'notes.db'), 'not a database\n', 'utf8');
  writeFileSync(join(backupsDir, 'manualA-wal.tmp'), 'x', 'utf8');
  mkdirSync(join(backupsDir, 'dir-99999999999999.db'), { recursive: true });

  const listed = run('snapshots', '--json');
  assert.equal(listed.status, 0, listed.stderr);
  const parsed = JSON.parse(listed.stdout);
  assert.equal(parsed.dir, backupsDir);
  assert.deepEqual(parsed.files, [nameB, nameA, 'pre-v22-1000.db'], 'only snapshot-shaped regular files, newest embedded timestamp first; strays and the directory excluded');
  assert.ok(!parsed.files.includes('notes.db') && !parsed.files.includes('manualA-wal.tmp') && !parsed.files.includes('dir-99999999999999.db'));

  // plain output: one name per line, real newlines, no literal backslash-n sequences
  const plain = run('snapshots');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `${nameB}\n${nameA}\npre-v22-1000.db\n`);
  assert.ok(!plain.stdout.includes('\\n'), 'must not contain a literal backslash-n separator');
  assert.deepEqual(plain.stdout.trimEnd().split('\n'), parsed.files);

  // files[0] is both accepted by rollback --from and what the default (no --from) rollback restores
  const byName = run('rollback', '--from', parsed.files[0], '--json');
  assert.equal(byName.status, 0, byName.stderr);
  assert.deepEqual(JSON.parse(byName.stdout), { restored: dbFile, from: join(backupsDir, nameB) });
  const byDefault = run('rollback', '--json');
  assert.equal(byDefault.status, 0, byDefault.stderr);
  assert.deepEqual(JSON.parse(byDefault.stdout), { restored: dbFile, from: join(backupsDir, nameB) });
  const doctor = run('doctor', '--json');
  assert.equal(doctor.status, 0, doctor.stderr);
});

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { backupTo } from '../../src/host/store/db.js';
import { listSnapshots, migrate, newestBackup } from '../../src/host/store/migrate.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 207 (8.6.157) — snapshots in the same millisecond never share (and never overwrite) a file.
 *
 * Observed on the 8.6.156 source (probe-snapshot-same-ms-r207.mjs, throwaway mkdtemp home, Store.now pinned so the
 * case is deterministic; cleanup removed): `store.snapshot('dup')` twice at the same millisecond returned the SAME
 * path `backups\dup-1798400000000.db` both times and `readdirSync(backups)` held only that one file — the second call
 * reported success while the first snapshot was gone. Root cause: `Store.snapshot` built `<label>-<now>.db`, and
 * `backupTo` (db.js) deleted an existing target before `VACUUM INTO`, so the second snapshot replaced the first
 * silently. The same collision is reachable with different labels that sanitise to one stem (`a b` and `a_b` both
 * become `a_b`, labels longer than 64 chars are cut, `pre-v22` and `manual-pre-v22` share the manual- prefix from
 * 8.6.151), and the automatic pre-migration backup `pre-v<target>-<now>.db` had the same overwrite path.
 *
 * Fix: `backupTo` refuses an existing target (it never deletes one); `Store.snapshot` and `migrate` keep the
 * embedded-epoch-ms meaning and advance the suffix by the smallest free step while the candidate exists. The
 * newer snapshot therefore also sorts as newer in listSnapshots / newestBackup, and an unrelated existing file at
 * the candidate name is preserved untouched. A later millisecond behaves exactly as before.
 */
const FIXED = 1798400000000;

test('Store.snapshot: same label in the same millisecond yields two real snapshots, newest first, no overwrite', (t) => {
  const { store, paths } = openTestStore(t, {}, { now: () => FIXED });
  const first = store.snapshot('dup');
  const second = store.snapshot('dup');
  assert.equal(basename(first), `dup-${FIXED}.db`);
  assert.equal(basename(second), `dup-${FIXED + 1}.db`, 'second snapshot advances the embedded ms by one free step');
  assert.notEqual(first, second);
  assert.equal(existsSync(first), true);
  assert.equal(existsSync(second), true);
  assert.ok(readFileSync(first).length > 0 && readFileSync(second).length > 0, 'both snapshots are non-empty files');
  assert.deepEqual(readdirSync(paths.backups).sort(), [`dup-${FIXED}.db`, `dup-${FIXED + 1}.db`]);
  // Both are real SQLite snapshots, not copies of the same path: opening the older one still works after the newer.
  assert.equal(listSnapshots(paths.backups)[0], `dup-${FIXED + 1}.db`, 'newest embedded ms sorts first');
  assert.equal(newestBackup(paths.backups), second, 'default rollback target is the newer snapshot');
  const third = store.snapshot('dup');
  assert.equal(basename(third), `dup-${FIXED + 2}.db`);
  assert.equal(readdirSync(paths.backups).length, 3, 'three calls leave three snapshots');
});

test('Store.snapshot: different labels folding to one sanitised stem keep separate files in the same millisecond', (t) => {
  const { store, paths } = openTestStore(t, {}, { now: () => FIXED });
  const spaced = store.snapshot('a b');
  const underscored = store.snapshot('a_b');
  const longA = store.snapshot('x'.repeat(70) + 'A');
  const longB = store.snapshot('x'.repeat(70) + 'B');
  assert.equal(basename(spaced), `a_b-${FIXED}.db`);
  assert.equal(basename(underscored), `a_b-${FIXED + 1}.db`, '"a b" and "a_b" share the stem a_b; the second gets the next free ms');
  assert.equal(basename(longA), `${'x'.repeat(64)}-${FIXED}.db`, 'a fresh stem starts at the pinned millisecond');
  assert.equal(basename(longB), `${'x'.repeat(64)}-${FIXED + 1}.db`, 'labels cut at 64 chars collide on the stem too');
  assert.deepEqual(readdirSync(paths.backups).sort(), [
    `a_b-${FIXED}.db`,
    `a_b-${FIXED + 1}.db`,
    `${'x'.repeat(64)}-${FIXED}.db`,
    `${'x'.repeat(64)}-${FIXED + 1}.db`,
  ]);
});

test('Store.snapshot and backupTo never clobber an existing file at the candidate name', (t) => {
  const { store, paths } = openTestStore(t, {}, { now: () => FIXED });
  const occupied = join(paths.backups, `keep-${FIXED}.db`);
  const sentinel = 'not a snapshot — belongs to the user';
  writeFileSync(occupied, sentinel, 'utf8');
  const taken = store.snapshot('keep');
  assert.equal(basename(taken), `keep-${FIXED + 1}.db`, 'the occupied timestamp is skipped');
  assert.equal(readFileSync(occupied, 'utf8'), sentinel, 'the pre-existing file is byte-for-byte untouched');
  assert.equal(existsSync(taken), true);
  assert.ok(readFileSync(taken).length > sentinel.length, 'the new snapshot is a real database copy');

  // backupTo's contract is now literal: an existing target is refused and left alone.
  const refusedTarget = join(paths.backups, 'occupied.db');
  writeFileSync(refusedTarget, 'do not delete me', 'utf8');
  assert.throws(() => backupTo(store.db, refusedTarget), /backup target already exists:/);
  assert.equal(readFileSync(refusedTarget, 'utf8'), 'do not delete me');
  // A directory that happens to sit at the candidate name is skipped the same way (never removed, never overwritten).
  const dirStem = `dirkeep-${FIXED}.db`;
  mkdirSync(join(paths.backups, dirStem));
  const aroundDirectory = store.snapshot('dirkeep');
  assert.equal(basename(aroundDirectory), `dirkeep-${FIXED + 1}.db`, 'the directory-shaped name is skipped');
  assert.equal(statSync(join(paths.backups, dirStem)).isDirectory(), true, 'the directory is still a directory');
  assert.deepEqual(readdirSync(paths.backups).sort(), [
    dirStem,
    `dirkeep-${FIXED + 1}.db`,
    `keep-${FIXED}.db`,
    `keep-${FIXED + 1}.db`,
    'occupied.db',
  ]);
});

test('migrate: a same-millisecond automatic backup skips an occupied pre-v<target>-<now>.db instead of replacing it', (t) => {
  const { store, paths } = openTestStore(t, {}, { now: () => FIXED });
  const occupied = join(paths.backups, `pre-v24-${FIXED}.db`);
  const sentinel = 'user copy at the migration-backup name';
  writeFileSync(occupied, sentinel, 'utf8');
  const result = migrate(store.db, {
    target: 24,
    backupDir: paths.backups,
    now: FIXED,
    migrations: [{ from: 23, to: 24, up() {} }, { from: 24, to: 25, up() {} }],
  });
  assert.equal(result.from, 23);
  assert.equal(result.to, 24);
  assert.equal(basename(result.backup), `pre-v24-${FIXED + 1}.db`, 'the pre-migration backup advances to the next free ms');
  assert.equal(readFileSync(occupied, 'utf8'), sentinel, 'the existing user file was not replaced by the migration backup');
  assert.ok(readFileSync(result.backup).length > sentinel.length, 'the migration backup is a real database copy');
  // The bumped name keeps the pre-v<N>-<digits>.db shape pruneBackups/listSnapshots understand.
  assert.deepEqual(listSnapshots(paths.backups).sort(), [`pre-v24-${FIXED}.db`, `pre-v24-${FIXED + 1}.db`]);
});

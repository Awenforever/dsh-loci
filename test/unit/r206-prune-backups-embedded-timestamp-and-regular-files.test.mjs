import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { pruneBackups } from '../../src/host/store/migrate.js';

/**
 * Round 205 (8.6.155) — pruneBackups ranks automatic migration backups by embedded epoch ms (like listSnapshots /
 * newestBackup), ignores non-regular entries, and never throws on stray directories or unreadable/missing dirs.
 *
 * Observed on the 8.6.154 source (probe-prune-r206.mjs, throwaway mkdtemp dirs, lines 4, cleanup removed, same
 * invocations before/after):
 *  - demo1 ranking: six real migration backups pre-v30-1798328000000..0004.db and pre-v30-1798329000000.db (the largest
 *    embedded timestamp = actual newest, but oldest mtime), plus an old copy pre-v22-1000.db with fresh mtime.
 *    BEFORE pruneBackups(dir, 5) → remaining ["pre-v22-1000.db","pre-v30-1798328000001.db".."pre-v30-1798328000004.db"]:
 *    the stale copy was kept (fresh mtime) and the actual newest migration backup pre-v30-1798329000000.db was DELETED
 *    (newest-real-kept=false old-copy-kept=true). AFTER → remaining ["pre-v30-1798328000001.db".."pre-v30-1798328000004.db",
 *    "pre-v30-1798329000000.db"]: newest-real-kept=true old-copy-kept=false.
 *  - demo2 stray directory: five regular pre-v30-… backups plus a DIRECTORY named pre-v30-1798329500000.db (oldest
 *    mtime). BEFORE pruneBackups(dir, 5) threw `ERR_FS_EISDIR: Path is a directory: rm returned EISDIR (is a
 *    directory) …\pre-v30-1798329500000.db`; the directory stayed. (pruneBackups is called inside migrate right after
 *    the backup is written, so a stray directory-shaped name could fail a migration.) AFTER → no throw; the directory
 *    is untouched and the five regular backups remain.
 *  - Root cause: `readdirSync(dir).filter(/^pre-v\d+-\d+\.db$/).map(statSync→mtimeMs).sort(mtime desc)` then
 *    `rmSync` each surplus name with no regular-file check and no try/catch; mtime-only ordering disagreed with
 *    8.6.149/8.6.150 listSnapshots/newestBackup ordering (embedded epoch ms first).
 * Fix (src/host/store/migrate.js pruneBackups only): readdirSync wrapped → missing/unreadable dir is a silent no-op
 * (best-effort cleanup must not fail a migration that already wrote its backup); each name matched against
 * /^pre-v\d+-(\d+)\.db$/; per-entry statSync in try/catch, entries that are not regular files (directories, links that
 * cannot be stat'ed, vanished entries) skipped; sort by embedded epoch ms desc, mtimeMs desc, name desc (same as
 * listSnapshots); delete files.slice(keep). Normal inputs keep the same "newest five automatic migration backups" result
 * when mtimes agree with names; manual snapshots (manual-/other labels) are still never touched by pruning.
 */
const now = Date.now();
function put(dir, name, mtimeOffset) {
  const p = join(dir, name);
  writeFileSync(p, 'x', 'utf8');
  const t = (now + mtimeOffset) / 1000;
  utimesSync(p, t, t);
  return p;
}

test('pruneBackups keeps the five newest by embedded timestamp even when an old copy has a fresher mtime', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-r206-rank-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'ranking');
  mkdirSync(dir);
  put(dir, 'pre-v30-1798328000000.db', -500_000);
  put(dir, 'pre-v30-1798328000001.db', -490_000);
  put(dir, 'pre-v30-1798328000002.db', -480_000);
  put(dir, 'pre-v30-1798328000003.db', -470_000);
  put(dir, 'pre-v30-1798328000004.db', -460_000);
  put(dir, 'pre-v30-1798329000000.db', -1_000_000); // actual newest by embedded timestamp, oldest mtime
  put(dir, 'pre-v22-1000.db', -1_000); // stale copy with fresh mtime
  pruneBackups(dir, 5);
  assert.deepEqual(readdirSync(dir).sort(), [
    'pre-v30-1798328000001.db',
    'pre-v30-1798328000002.db',
    'pre-v30-1798328000003.db',
    'pre-v30-1798328000004.db',
    'pre-v30-1798329000000.db',
  ]);
  assert.equal(readdirSync(dir).includes('pre-v30-1798329000000.db'), true, 'newest real migration backup survives');
  assert.equal(readdirSync(dir).includes('pre-v22-1000.db'), false, 'stale copied pre-v22 copy is the one pruned');

  // tie on embedded timestamp → mtime decides; tie on both → name descending (same as listSnapshots)
  const tie = join(base, 'tie');
  mkdirSync(tie);
  put(tie, 'pre-v30-500.db', -20_000);
  put(tie, 'pre-v31-500.db', -20_000);
  put(tie, 'pre-v32-500.db', -10_000); // same embedded ts, newest mtime
  pruneBackups(tie, 1);
  assert.deepEqual(readdirSync(tie), ['pre-v32-500.db']);
  assert.equal(readdirSync(tie).includes('pre-v32-500.db'), true);
});

test('pruneBackups ignores a directory named like a backup, leaves manual snapshots untouched and tolerates a missing dir', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-r206-stray-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const dir = join(base, 'stray');
  mkdirSync(dir);
  for (let i = 0; i < 5; i += 1) put(dir, `pre-v30-17983280000${i}0.db`, -100_000 + i * 1000);
  const dirName = 'pre-v30-1798329500000.db';
  mkdirSync(join(dir, dirName));
  const oldT = (now - 200_000) / 1000;
  utimesSync(join(dir, dirName), oldT, oldT); // oldest mtime → would have been in the delete slice before
  put(dir, 'manual-1798329000000.db', -1_000_000);
  put(dir, 'notes.db', -2_000_000);
  assert.doesNotThrow(() => pruneBackups(dir, 5));
  const left = readdirSync(dir).sort();
  assert.deepEqual(left, [
    'manual-1798329000000.db',
    'notes.db',
    'pre-v30-1798328000000.db',
    'pre-v30-1798328000010.db',
    'pre-v30-1798328000020.db',
    'pre-v30-1798328000030.db',
    'pre-v30-1798328000040.db',
    'pre-v30-1798329500000.db',
  ]);
  assert.equal(statSync(join(dir, dirName)).isDirectory(), true, 'directory stays untouched');
  assert.equal(left.includes('manual-1798329000000.db'), true, 'manual snapshot still never pruned');
  assert.doesNotThrow(() => pruneBackups(join(base, 'does-not-exist'), 5));
});

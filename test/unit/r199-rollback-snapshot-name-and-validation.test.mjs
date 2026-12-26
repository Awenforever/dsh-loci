import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 199 (8.6.148) — `rollback --from`: a snapshot NAME from the backups dir is accepted, and the restore source is
 * validated before anything replaces the live database.
 *
 * Observed on the 8.6.147 source (probe-rollback-r199.mjs, throwaway --home + DSH_HOME, lines 11, cleanup removed):
 *  - `snapshot --label r199 --json` → {file:"…/backups/r199-….db"}; `snapshots --json` → {dir:"…/backups", files:["r199-….db"]}.
 *  - `rollback --from r199-….db --json` (the name snapshots lists) → exit 1 {"error":"backup not found: r199-….db"}; only
 *    the full path worked, because --from was handed to the restore as a raw cwd-relative path.
 *  - `rollback --from <home>/not-a-database.txt --json` → exit 0 {"restored":"…/memory.db","from":"…/not-a-database.txt"};
 *    memory.db went from 253952 bytes to 41 bytes headed "this is definite", and `doctor --json` then failed with
 *    {"error":"file is not a database","action":"doctor"}. A foreign SQLite file or a newer-schema snapshot would be
 *    copied the same way.
 * Fix: cli.mjs rollback looks the --from value up in paths.backups first (a regular file there wins) and otherwise keeps
 * it as an explicit path; migrate.js restoreDatabaseFile calls validateRestorableBackup first — exists as a regular
 * file, opens read-only as SQLite, PRAGMA quick_check = ok, has the Loci core `memory` table, schema version not newer
 * than SCHEMA_VERSION (older is fine, it migrates on next open). Refusals are clean `rollback failed: …` /
 * {error, action:"rollback"} exit 1 and leave memory.db untouched.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const SQLITE_MAGIC = 'SQLite format 3\u0000';

function homeWithSnapshot(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r199-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const snap = run('snapshot', '--label', 'r199', '--json');
  assert.equal(snap.status, 0, snap.stderr);
  const snapJson = JSON.parse(snap.stdout);
  assert.equal(snapJson.label, 'r199');
  const lists = run('snapshots', '--json');
  assert.equal(lists.status, 0, lists.stderr);
  const listJson = JSON.parse(lists.stdout);
  const backupsDir = join(home, 'memory', 'loci', 'backups');
  assert.equal(listJson.dir, backupsDir);
  const basename = snapJson.file.slice(snapJson.file.lastIndexOf('\\') + 1) === snapJson.file ? snapJson.file.slice(snapJson.file.lastIndexOf('/') + 1) : snapJson.file.replace(/\\/g, '/').split('/').pop();
  assert.ok(listJson.files.includes(basename), 'snapshots lists the snapshot under its bare name');
  return { home, run, snapJson, listJson, backupsDir, basename };
}

test('rollback --from accepts the bare snapshot name that snapshots lists, and still accepts the explicit path', (t) => {
  const { home, run, snapJson, backupsDir, basename } = homeWithSnapshot(t);
  const dbFile = join(home, 'memory', 'loci', 'memory.db');
  const byName = run('rollback', '--from', basename, '--json');
  assert.equal(byName.status, 0, byName.stderr);
  assert.equal(byName.stderr, '');
  assert.deepEqual(JSON.parse(byName.stdout), { restored: dbFile, from: join(backupsDir, basename) });
  const byPath = run('rollback', '--from', snapJson.file, '--json');
  assert.equal(byPath.status, 0, byPath.stderr);
  assert.deepEqual(JSON.parse(byPath.stdout), { restored: dbFile, from: snapJson.file });
  // plain output names the resolved backups-dir path too
  const plain = run('rollback', '--from', basename);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, `restored ${dbFile} from ${join(backupsDir, basename)}\n`);
  // a name that is nowhere is still `backup not found: <value>` (r191 contract unchanged)
  const missing = run('rollback', '--from', 'no-such-snapshot', '--json');
  assert.equal(missing.status, 1);
  assert.equal(missing.stderr, '');
  assert.deepEqual(JSON.parse(missing.stdout), { error: 'backup not found: no-such-snapshot', action: 'rollback' });
  // and the restored store still opens
  const doctor = run('doctor', '--json');
  assert.equal(doctor.status, 0, doctor.stderr);
});

test('rollback --from refuses a text file, a foreign SQLite database, an empty file or a newer-schema snapshot without touching memory.db', (t) => {
  const { home, run, snapJson } = homeWithSnapshot(t);
  const dbFile = join(home, 'memory', 'loci', 'memory.db');
  const before = readFileSync(dbFile);
  const expectRefusal = (file, message) => {
    const json = run('rollback', '--from', file, '--json');
    assert.equal(json.status, 1, json.stderr);
    assert.equal(json.stderr, '');
    assert.deepEqual(JSON.parse(json.stdout), { error: message, action: 'rollback' });
    const plain = run('rollback', '--from', file);
    assert.equal(plain.status, 1, plain.stderr);
    assert.equal(plain.stdout, '');
    assert.equal(plain.stderr, `rollback failed: ${message}\n`);
    assert.ok(readFileSync(dbFile).equals(before), 'memory.db must be byte-for-byte untouched after a refused rollback');
  };

  // 1. plain text
  const junk = join(home, 'not-a-database.txt');
  writeFileSync(junk, 'this is definitely not a sqlite database\n', 'utf8');
  expectRefusal(junk, `not a SQLite database: ${junk}`);

  // 2. a real SQLite database that is not a Loci store
  const foreign = join(home, 'foreign.db');
  const fdb = new DatabaseSync(foreign);
  fdb.exec('CREATE TABLE other (x TEXT)');
  fdb.close();
  expectRefusal(foreign, `not a Loci database: ${foreign}`);

  // 3. an empty file (SQLite opens it as an empty database without a memory table)
  const empty = join(home, 'empty.db');
  writeFileSync(empty, '');
  expectRefusal(empty, `not a Loci database: ${empty}`);

  // 4. a Loci snapshot written by a newer schema build
  const newer = join(home, 'newer.db');
  copyFileSync(snapJson.file, newer);
  const ndb = new DatabaseSync(newer);
  // databaseVersion() prefers meta.schema_version over PRAGMA user_version; forge both so the copy really claims 999
  ndb.exec("INSERT INTO meta (key, value) VALUES ('schema_version', '999') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
  ndb.exec('PRAGMA user_version = 999');
  ndb.close();
  expectRefusal(newer, `backup schema v999 is newer than this build (v23); upgrade dsh-loci instead of restoring it`);

  // the live database is still a healthy Loci store after all four refusals
  assert.equal(readFileSync(dbFile).subarray(0, 16).toString('latin1'), SQLITE_MAGIC);
  const doctor = run('doctor', '--json');
  assert.equal(doctor.status, 0, doctor.stderr);
  const stats = run('stats', '--json');
  assert.equal(stats.status, 0, stats.stderr);
  assert.equal(JSON.parse(stats.stdout).schemaVersion, 23);

  // a genuine raw copy of the live database and the original snapshot are still restorable
  const rawCopy = join(home, 'raw-copy.db');
  copyFileSync(dbFile, rawCopy);
  const rawRestore = run('rollback', '--from', rawCopy, '--json');
  assert.equal(rawRestore.status, 0, rawRestore.stderr);
  const snapRestore = run('rollback', '--from', snapJson.file, '--json');
  assert.equal(snapRestore.status, 0, snapRestore.stderr);
  assert.equal(run('doctor', '--json').status, 0);
});

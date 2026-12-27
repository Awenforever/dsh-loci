import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { listSnapshots, newestBackup } from '../../src/host/store/migrate.js';

/**
 * Round 204 (8.6.154) — the snapshot list reports a backups path that is not a directory (or cannot be read) in the
 * same words the other backup/export/import paths already use instead of Node's raw ENOTDIR scan error.
 *
 * Observed on the 8.6.153 source (probe-backups-not-dir-r205.mjs, throwaway --home + DSH_HOME, lines 7, cleanup
 * removed, same invocations before/after): control `snapshot --label alpha --json` exit 0 creates the store and
 * backups dir; then the backups directory is replaced by a regular file containing text. BEFORE — `doctor --json`
 * exit 1 {"error":"not a directory: <backups>","action":"doctor"} (already clean), `snapshot --label beta --json` exit
 * 1 same clean message, but `snapshots --json` exit 1 {"error":"ENOTDIR: not a directory, scandir '<backups>'",
 * "action":"snapshots"} and plain `rollback --json` exit 1 {"error":"ENOTDIR: not a directory, scandir '<backups>'",
 * "action":"rollback"} — raw Node errors leaking the syscall. (was not crashing; both exited 1 cleanly wrapped, just
 * with the raw message.) Root cause: listSnapshots in src/host/store/migrate.js did existsSync(dir) ? readdirSync(dir)
 * directly; snapshots and default rollback both reach it through newestBackup/listSnapshots. AFTER — listSnapshots
 * stats the path first: a non-directory throws `not a directory: <dir>`, and stat/readdir failures throw
 * `cannot read backups directory: <dir> (<fs message>)`; `snapshots --json` and `rollback --json` now answer the same
 * `not a directory: <backups>` error text as doctor/snapshot; missing directory still [] / undefined; normal listings
 * unchanged. Scope: only listSnapshots (early path checks; the rest of the function is unchanged) + docs + r205.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

test('listSnapshots/newestBackup: missing dir is empty, a regular file at the backups path rejects with not a directory, normal listings unchanged', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-r205-lib-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const missing = join(base, 'missing');
  assert.deepEqual(listSnapshots(missing), []);
  assert.equal(newestBackup(missing), undefined);

  const dir = join(base, 'backups');
  mkdirSync(dir);
  writeFileSync(join(dir, 'zeta-1700000000000.db'), 'x', 'utf8');
  writeFileSync(join(dir, 'alpha-1700000000001.db'), 'x', 'utf8');
  writeFileSync(join(dir, 'notes.db'), 'not sqlite', 'utf8');
  mkdirSync(join(dir, 'dir-99999999999999.db'));
  assert.deepEqual(listSnapshots(dir), ['alpha-1700000000001.db', 'zeta-1700000000000.db']);
  assert.equal(newestBackup(dir), join(dir, 'alpha-1700000000001.db'));

  const notDir = join(base, 'backups-is-a-file');
  writeFileSync(notDir, 'not a directory', 'utf8');
  assert.throws(() => listSnapshots(notDir), (error) => error instanceof Error && error.message === `not a directory: ${notDir}`);
  assert.throws(() => newestBackup(notDir), (error) => error instanceof Error && error.message === `not a directory: ${notDir}`);
});

test('CLI: snapshots and default rollback report "not a directory: <backups>" like doctor and snapshot; plain output stays one clean stderr line', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r205-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
    let parsed; try { parsed = JSON.parse(r.stdout); } catch {}
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '', parsed };
  };
  const snap = run('snapshot', '--label', 'alpha', '--json');
  assert.equal(snap.status, 0, snap.stderr);
  assert.match(basename(snap.parsed.file), /^alpha-\d+\.db$/);
  const backups = join(home, 'memory', 'loci', 'backups');
  rmSync(backups, { recursive: true, force: true });
  writeFileSync(backups, 'not a directory', 'utf8');
  const message = `not a directory: ${backups}`;

  const listed = run('snapshots', '--json');
  assert.equal(listed.status, 1);
  assert.deepEqual(listed.parsed, { error: message, action: 'snapshots' });
  assert.equal(listed.stderr, '');
  const listedPlain = run('snapshots');
  assert.equal(listedPlain.status, 1);
  assert.equal(listedPlain.stdout, '');
  assert.equal(listedPlain.stderr.trim(), `snapshots failed: ${message}`);

  const rb = run('rollback', '--json');
  assert.equal(rb.status, 1);
  assert.deepEqual(rb.parsed, { error: message, action: 'rollback' });

  const doc = run('doctor', '--json');
  assert.equal(doc.status, 1);
  assert.deepEqual(doc.parsed, { error: message, action: 'doctor' });
  const docPlain = run('doctor');
  assert.equal(docPlain.status, 1);
  assert.equal(docPlain.stderr.trim(), `doctor failed: ${message}`);

  const next = run('snapshot', '--label', 'beta', '--json');
  assert.equal(next.status, 1);
  assert.deepEqual(next.parsed, { error: message, action: 'snapshot' });
});

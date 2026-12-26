import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 191 (8.6.141) — CLI failure reporting, part 2 (after purge in 8.6.140).
 *
 * Observed on the 8.6.140 source (probe-error-audit-r191.mjs, seeded throwaway homes): several commands still let
 * store / migrate / path errors escape as uncaught exceptions — Node printed a source line and stack trace on stderr,
 * stdout stayed empty, exit 1, and even `--json` produced no JSON:
 *   - `verify --id m_does_not_exist` (pin or --unpin) → store.js:1735 MemoryNotFoundError stack;
 *   - `rollback --from no-such-snapshot` → migrate.js:875 `backup not found: …` stack; `rollback` with no snapshot
 *     and the WAL guard printed plain stderr ignoring --json;
 *   - `import --dir <missing>` → paths.js:64 `refusing path outside …` stack;
 *   - `migrate --target 999` → migrate.js:830 `no migration from schema v23 to v24` stack.
 * Fix (scripts/cli.mjs: verify / rollback / import / migrate cases only): each failure is reported the way purge and
 * archive already do — exit 1; with --json stdout gets `{error, action}` (action is 'verify' | 'rollback' | 'import' |
 * 'migrate'); without it one stderr line `<command> failed: <message>` and stdout stays empty. Success paths and the
 * r155 argument-validation contract (exit 2 + usage on stderr) are unchanged; store/migrate logic is untouched.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
function setup(t) {
  const h = openTestStore(t);
  const fields = workspaceFields(h.scopes);
  const write = (title) =>
    h.store.write({ ...fields, class: 'boundary', trustSource: 'user', status: 'active', title, body: 'Remove nothing without an absolute path assertion.' }).entry;
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', h.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: h.home },
      timeout: 40_000,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { h, write, run };
}
const cleanJson = (r, status, expected) => {
  assert.equal(r.status, status, `exit ${status} (stderr: ${r.stderr.slice(0, 120)})`);
  assert.equal(r.stderr, '');
  assert.ok(!r.stdout.includes('file:///') && !r.stdout.includes('    at '), 'no stack trace in JSON stdout');
  assert.deepEqual(JSON.parse(r.stdout), expected);
};

test('verify: missing id is reported cleanly (plain one line, --json {error, action:verify}); pin/unpin success output unchanged', (t) => {
  const { h, write, run } = setup(t);
  const a = write('r191 verify target');
  // plain refusal
  const plain = run('verify', '--id', 'm_does_not_exist');
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, '');
  assert.equal(plain.stderr, 'verify failed: memory not found: m_does_not_exist\n');
  assert.ok(!plain.stderr.includes('file:///') && !plain.stderr.includes('store.js:') && !plain.stderr.includes('    at '));
  // --json refusals: pin and unpin
  cleanJson(run('verify', '--id', 'm_does_not_exist', '--json'), 1, { error: 'memory not found: m_does_not_exist', action: 'verify' });
  cleanJson(run('verify', '--id', 'm_does_not_exist', '--unpin', '--json'), 1, { error: 'memory not found: m_does_not_exist', action: 'verify' });
  // success path unchanged: plain text and JSON entry with pinned state; entry still exists
  const pinned = run('verify', '--id', a.id);
  assert.equal(pinned.status, 0, pinned.stderr);
  assert.equal(pinned.stdout, `${a.id} → pinned\n`);
  const j = run('verify', '--id', a.id, '--json');
  assert.equal(j.status, 0, j.stderr);
  assert.equal(j.stderr, '');
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.id, a.id);
  assert.equal(parsed.pinned, true);
  const unpinned = run('verify', '--id', a.id, '--unpin');
  assert.equal(unpinned.status, 0, unpinned.stderr);
  assert.equal(unpinned.stdout, `${a.id} → unpinned\n`);
  assert.equal(h.store.get(a.id).entry.pinned, false);
  // r155 contract: argument errors are still exit 2 with usage on stderr
  const bad = run('verify', '--id', a.id, '--unpn', '--json');
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.ok(bad.stderr.startsWith('verify: unexpected argument --unpn\n'));
});

test('rollback: missing snapshot / no snapshots / WAL guard all honor --json with {error, action:rollback} and never print a stack; snapshot → rollback success unchanged', (t) => {
  // Rollback is exercised on its own closed-store homes (an open Store in openTestStore keeps a WAL file present,
  // which would hit the WAL guard before the other cases).
  const base = mkdtempSync(join(tmpdir(), 'loci-r191-rollback-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  let n = 0;
  const freshHome = () => {
    n += 1;
    const home = join(base, `home-${n}`);
    mkdirSync(home);
    return home;
  };
  const runIn = (home, ...args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 40_000 });
  // 1. named backup that does not exist (used to be an uncaught migrate.js:875 stack)
  const missingPlain = runIn(freshHome(), 'rollback', '--from', 'no-such-snapshot');
  assert.equal(missingPlain.status, 1);
  assert.equal(missingPlain.stdout, '');
  assert.equal(missingPlain.stderr, 'rollback failed: backup not found: no-such-snapshot\n');
  cleanJson(runIn(freshHome(), 'rollback', '--from', 'no-such-snapshot', '--json'), 1, { error: 'backup not found: no-such-snapshot', action: 'rollback' });
  // 2. no snapshot at all (plain guards used to ignore --json)
  const nonePlain = runIn(freshHome(), 'rollback');
  assert.equal(nonePlain.status, 1);
  assert.equal(nonePlain.stdout, '');
  assert.equal(nonePlain.stderr, 'rollback failed: no snapshot found\n');
  cleanJson(runIn(freshHome(), 'rollback', '--json'), 1, { error: 'no snapshot found', action: 'rollback' });
  // 3. WAL present: guard message, now with the same prefix / JSON shape
  const walHome = freshHome();
  const memDir = join(walHome, 'memory', 'loci');
  mkdirSync(memDir, { recursive: true });
  writeFileSync(join(memDir, 'memory.db-wal'), '', 'utf8');
  const walPlain = runIn(walHome, 'rollback', '--from', 'no-such-snapshot');
  assert.equal(walPlain.status, 1);
  assert.equal(walPlain.stdout, '');
  assert.equal(walPlain.stderr, 'rollback failed: refusing to restore while a WAL exists; stop every Harness instance first\n');
  cleanJson(runIn(walHome, 'rollback', '--from', 'no-such-snapshot', '--json'), 1, { error: 'refusing to restore while a WAL exists; stop every Harness instance first', action: 'rollback' });
  // 4. argument contract unchanged (r155)
  const typo = runIn(freshHome(), 'rollback', '--frm', 'x');
  assert.equal(typo.status, 2);
  assert.equal(typo.stdout, '');
  assert.ok(typo.stderr.startsWith('rollback: unexpected argument --frm\n'));
  // 5. success path on a separate throwaway home with a real snapshot: snapshot --json then rollback --from <file>
  const home = freshHome();
  const snap = runIn(home, 'snapshot', '--label', 'r191', '--json');
  assert.equal(snap.status, 0, snap.stderr);
  assert.equal(snap.stderr, '');
  const snapJson = JSON.parse(snap.stdout);
  assert.ok(typeof snapJson.file === 'string' && snapJson.file.length > 0);
  const rb = runIn(home, 'rollback', '--from', snapJson.file, '--json');
  assert.equal(rb.status, 0, rb.stderr);
  assert.equal(rb.stderr, '');
  const rbJson = JSON.parse(rb.stdout);
  assert.equal(rbJson.from, snapJson.file);
  assert.ok(typeof rbJson.restored === 'string' && rbJson.restored.length > 0);
});

test('import: a missing directory is reported cleanly (no paths.js stack) and an empty-directory import success is unchanged', (t) => {
  const { h, run } = setup(t);
  // missing dir refusal
  const missingPlain = run('import', '--dir', join(h.home, 'no-such-dir'));
  assert.equal(missingPlain.status, 1);
  assert.equal(missingPlain.stdout, '');
  assert.ok(missingPlain.stderr.startsWith('import failed: refusing path outside '), missingPlain.stderr.slice(0, 140));
  assert.ok(missingPlain.stderr.includes(join(h.home, 'no-such-dir')), 'the refused directory is named in the message');
  assert.ok(missingPlain.stderr.endsWith('\n'));
  assert.ok(!missingPlain.stderr.includes('file:///') && !missingPlain.stderr.includes('    at '));
  const missingJson = run('import', '--dir', join(h.home, 'no-such-dir'), '--json');
  assert.equal(missingJson.status, 1);
  assert.equal(missingJson.stderr, '');
  assert.ok(!missingJson.stdout.includes('file:///') && !missingJson.stdout.includes('    at '));
  const missingParsed = JSON.parse(missingJson.stdout);
  assert.equal(missingParsed.action, 'import');
  assert.ok(missingParsed.error.startsWith('refusing path outside '));
  assert.ok(missingParsed.error.includes(join(h.home, 'no-such-dir')));
  // success path unchanged: an empty directory imports nothing, plain and JSON
  const emptyDir = join(h.home, 'memory', 'loci', 'r191-empty-import');
  mkdirSync(emptyDir);
  const okPlain = run('import', '--dir', emptyDir);
  assert.equal(okPlain.status, 0, okPlain.stderr);
  assert.equal(okPlain.stderr, '');
  assert.equal(okPlain.stdout, 'imported 0 · skipped 0 · errors 0\n');
  const okJson = run('import', '--dir', emptyDir, '--json');
  assert.equal(okJson.status, 0, okJson.stderr);
  assert.equal(okJson.stderr, '');
  const parsed = JSON.parse(okJson.stdout);
  assert.equal(parsed.imported, 0);
  assert.equal(parsed.skipped, 0);
  assert.deepEqual(parsed.errors, []);
});

test('migrate: an impossible target is reported cleanly (plain one line / --json {error, action:migrate})', (t) => {
  const { run } = setup(t);
  const plain = run('migrate', '--target', '999');
  assert.equal(plain.status, 1);
  assert.equal(plain.stdout, '');
  assert.ok(plain.stderr.startsWith('migrate failed: no migration from schema v23 to '), plain.stderr.slice(0, 140));
  assert.ok(plain.stderr.endsWith('\n'));
  assert.ok(!plain.stderr.includes('file:///') && !plain.stderr.includes('    at '));
  const j = run('migrate', '--target', '999', '--json');
  assert.equal(j.status, 1);
  assert.equal(j.stderr, '');
  assert.ok(!j.stdout.includes('file:///') && !j.stdout.includes('    at '));
  const parsed = JSON.parse(j.stdout);
  assert.equal(parsed.action, 'migrate');
  assert.ok(parsed.error.startsWith('no migration from schema v23 to '));
  // r180/r155 contract: malformed target is still refused with exit 2 before opening anything
  const bad = run('migrate', '--target', 'abc', '--json');
  assert.equal(bad.status, 2);
  assert.equal(bad.stdout, '');
  assert.ok(bad.stderr.startsWith('migrate: --target must be a whole number >= 1\n'));
});

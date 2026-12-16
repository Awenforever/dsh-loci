import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * `dsh-loci doctor --home <fresh home>` used to crash with `database does not exist` on a home that had never
 * been used. The tarball smoke test in CI runs exactly that command on an empty directory; the crash was hidden
 * locally because the developer home already had a store. A fresh home is a normal state, not an unhealthy store,
 * and a read-only doctor must not create or migrate a database just to answer.
 */

const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function run(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
  });
}

test('doctor on a fresh home reports a fresh home and exits 0, creating nothing', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-doctor-fresh-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const result = run(['doctor', '--home', home]);
  assert.equal(result.status, 0, `doctor must not fail on a fresh home: ${result.stderr.slice(0, 300)}`);
  assert.match(result.stdout, /^loci doctor: ok — /, 'fresh home is a healthy, checkable state');
  assert.match(result.stdout, /\[ok\] database: not created yet/, 'the database row says there is nothing yet');
  assert.match(result.stdout, /fresh home/, 'the summary names the state');
  assert.equal(existsSync(join(home, 'memory')), false, 'a read-only doctor must not create the memory directory');
});

test('doctor --json on a fresh home carries the same single check', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-doctor-json-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const result = run(['--json', 'doctor', '--home', home]);
  assert.equal(result.status, 0, result.stderr.slice(0, 300));
  const report = JSON.parse(result.stdout);
  assert.equal(report.status, 'ok');
  assert.equal(report.checks.length, 1);
  assert.equal(report.checks[0].name, 'database');
  assert.equal(report.checks[0].status, 'ok');
});

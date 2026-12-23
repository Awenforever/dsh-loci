import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Round 97 (8.6.55): the stale one-off quarantine-legacy-echoes.mjs diagnostic (pre-v20 schema, removed
 * store.setTrust) is retired into an inert notice. It must not import the store, open any memory root, or offer a
 * write path; running it prints the retirement notice and exits with code 2.
 */
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const script = join(repoRoot, 'scripts', 'diag', 'quarantine-legacy-echoes.mjs');

test('R97: quarantine-legacy-echoes.mjs is an inert retirement notice (no store, no live/data access, exit 2)', () => {
  const source = readFileSync(script, 'utf8');
  assert.equal(source.includes('new Store'), false, 'the retired diagnostic must not construct a Store');
  assert.equal(source.includes('memory.db'), false, 'the retired diagnostic must not reference the live database');
  assert.equal(/^\s*import\s/m.test(source), false, 'the retired diagnostic has no imports (cannot touch config/paths/store)');
  assert.equal(source.includes('process.argv.includes'), false, 'it ignores --apply and has no write branch');

  // Run it with an isolated HOME/USERPROFILE pointing at a nonexistent temp path; it must exit 2 immediately and
  // create nothing there (no store open, no directories).
  const isolated = join(process.env.TEMP ?? process.env.TMP ?? '.', `loci-r97-inert-${process.pid}-${Date.now()}`);
  const result = spawnSync(process.execPath, [script, '--apply'], {
    cwd: repoRoot,
    env: { ...process.env, HOME: isolated, USERPROFILE: isolated, DSH_HOME: isolated },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(result.status, 2, 'retired script exits with code 2');
  assert.match(result.stderr, /RETIRED:/);
  assert.match(result.stderr, /no store was opened/i);
  assert.equal(result.stdout.trim(), '');
  assert.equal(result.signal, null);
  // No directory was created at the isolated home by the script.
  assert.equal(existsSync(isolated), false, 'the script creates nothing under the isolated home');
  assert.equal(result.error, undefined);
});

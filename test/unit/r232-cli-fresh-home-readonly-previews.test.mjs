import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 232 (8.6.181) — two read-only CLI commands on a fresh home with no memory.db yet.
 *
 * `withStore(fn, { readOnly: true })` deliberately returns `fn(null)` when `memory.db` does not exist so a question
 * never creates/migrates a store. `procedure-tree` and `verify-preview` dereferenced `store.db` without checking that
 * null: on a fresh `--home` both exited 1 with `Cannot read properties of null (reading 'db')` (observed on the 8.6.180
 * source: JSON `{error, action}` and human `... failed: Cannot read properties of null (reading 'db')`, db still absent).
 * Fix: a null store means an empty forest / an empty preview (`buildProcedureForest([])` / `buildVerifyPreview([])`),
 * so both commands print their normal zero counts, never touch the filesystem and never create `memory.db`.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function freshHome() {
  const parent = mkdtempSync(join(tmpdir(), 'loci-r232-'));
  const home = join(parent, 'fresh-home'); // intentionally not created before the CLI runs
  return { parent, home };
}

function runCli(args, home) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    timeout: 30_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('procedure-tree on a fresh home prints an empty forest (JSON and human), exits 0, and creates no memory.db', () => {
  for (const json of [true, false]) {
    const { parent, home } = freshHome();
    try {
      const r = runCli(json ? ['procedure-tree', '--json'] : ['procedure-tree'], home);
      assert.equal(r.status, 0, `procedure-tree exit 0 (json=${json}); stderr: ${r.stderr}`);
      assert.equal(r.stderr, '', 'no error text');
      assert.doesNotMatch(r.stdout + r.stderr, /Cannot read properties of null/);
      if (json) {
        assert.deepEqual(JSON.parse(r.stdout), {
          version: 1,
          procedureCount: 0,
          goalCount: 0,
          multiBranchGoalCount: 0,
          interchangeableGroupCount: 0,
          interchangeableProcedureCount: 0,
          roots: [],
        });
      } else {
        assert.equal(r.stdout.trim(), 'procedures 0 · goals 0 · multi-branch goals 0 · interchangeable groups 0');
      }
      assert.equal(existsSync(join(home, 'memory', 'loci', 'memory.db')), false, 'read-only preview must not create memory.db');
      assert.equal(existsSync(join(home, 'memory')), false, 'fresh home stays untouched');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
});

test('verify-preview on a fresh home prints an empty read-only preview (JSON and human), exits 0, and creates no memory.db', () => {
  for (const json of [true, false]) {
    const { parent, home } = freshHome();
    try {
      const r = runCli(json ? ['verify-preview', '--json'] : ['verify-preview'], home);
      assert.equal(r.status, 0, `verify-preview exit 0 (json=${json}); stderr: ${r.stderr}`);
      assert.equal(r.stderr, '', 'no error text');
      assert.doesNotMatch(r.stdout + r.stderr, /Cannot read properties of null/);
      if (json) {
        const value = JSON.parse(r.stdout);
        assert.equal(value.mode, 'preview');
        assert.equal(value.executed, false);
        assert.equal(value.total, 0);
        assert.deepEqual(value.counts, { concrete_command: 0, template_or_mixed: 0, prose_or_expression: 0 });
        assert.deepEqual(value.flagCounts, {});
        assert.deepEqual(value.items, []);
        assert.match(value.note, /No verifyCmd was executed/);
      } else {
        assert.match(r.stdout, /^verifyCmd preview — READ-ONLY, NO COMMAND EXECUTED\n/);
        assert.match(r.stdout, /active procedures 0 · concrete_command 0 · template_or_mixed 0 · prose_or_expression 0/);
        assert.match(r.stdout, /NOTE: static preview only; no command executed; concrete_command is not a safety verdict\./);
      }
      assert.equal(existsSync(join(home, 'memory', 'loci', 'memory.db')), false, 'read-only preview must not create memory.db');
      assert.equal(existsSync(join(home, 'memory')), false, 'fresh home stays untouched');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
});

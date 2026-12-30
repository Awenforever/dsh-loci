import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes, selectScope } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 234 (8.6.183) — the two axis/budget lab reports against isolated `DSH_HOME` fixtures.
 *
 * Observed on the live store during the read-only review (521 entries, clock 293.4 μ, R=400):
 *  - `npm run axis:acceptance` reported FAIL for 三档分布 with entrance 301 / spreading 220 / nearZero 0.
 *    A fresh entry lands at +R and moves left one μ per μ; at clock 293.4 the leftmost possible fresh entry is
 *    still at +106.6, so no entry can reach the near-zero bucket (p < +0.05R, i.e. < 20) before clock > 380 μ.
 *    The script's "young" guard used 0.1R = 40 μ, so it called a structurally expected absence a FAIL. It also
 *    hard-coded 400 and ignored DSH_HOME / the script's real location.
 *  - `npm run budget:report` reported compression total 0 although the live audit.jsonl has 119 shrinking
 *    `write/update` events (138 with bytesBefore, 117 with overBefore suggested/hard). The report read
 *    `copyDir/audit.jsonl`, but the copy loop copied only memory.db / -wal / -shm, so it never saw any event.
 *
 * These tests spawn the real scripts with a throwaway DSH_HOME and verify the fixed readings; they never touch
 * the default live store.
 */

const axisScript = fileURLToPath(new URL('../../scripts/lab/axis-acceptance.mjs', import.meta.url));
const budgetScript = fileURLToPath(new URL('../../scripts/lab/budget-report.mjs', import.meta.url));

function runScript(script, home) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', script, '--json'], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    timeout: 120000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

test('axis:acceptance treats clock 293.4 μ of R=400 as too young (PENDING), not a failed three-tier shape', () => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r234-axis-'));
  try {
    const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
    const config = effectiveConfig({});
    const store = new Store({
      memoryRoot: root,
      paths: layout(root),
      config,
      live: (key) => config[key],
      pluginVersion: 'r234-fixture',
    });
    const scopes = resolveScopes({ sessionId: 'r234', cwd: home });
    const { scope, key, label } = selectScope(scopes, 'workspace');
    const entry = (suffix) => ({
      scope,
      scopeKey: key,
      scopeLabel: label,
      class: 'episode',
      status: 'active',
      trustSource: 'user',
      title: `r234 ${suffix}`,
      body: 'r234 fixture body',
      situation: 's',
      attempt: 'a',
      outcome: 'o',
      next: 'n',
      evidence: 'e',
    });
    store.write(entry('a'));
    store.write(entry('b'));
    // Two fresh entries at clock ~1.4; moving the store clock to 293.4 puts them around p=107 (spreading).
    // No near-zero entry is possible yet for a store this young, but the old 40 μ guard would have called it FAIL.
    store.db.prepare("UPDATE meta SET value = ? WHERE key = 'mu_now'").run('293.4');
    store.close();

    const run = runScript(axisScript, home);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const rows = JSON.parse(run.stdout);
    const shape = rows.find((row) => row.name === '三档分布');
    assert.ok(shape, 'three-tier criterion is reported');
    assert.equal(shape.verdict, 'PENDING', shape.detail);
    assert.match(shape.detail, /clock 293\.4 μ of R=400/);
    assert.match(shape.detail, /nearZero 0/);
    assert.match(shape.detail, /needs > 380 μ/);
    assert.equal(rows.some((row) => row.verdict === 'FAIL'), false, 'no criterion fails on this young store');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('budget:report copies audit.jsonl and counts shrinking write/update events as compression', () => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r234-budget-'));
  try {
    const root = join(home, 'memory', 'loci');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, 'audit.jsonl'),
      JSON.stringify({
        ts: 1,
        event: 'write',
        id: 'm_r234',
        rev: 2,
        op: 'update',
        bytes: 800,
        bytesBefore: 1000,
        mu: 5,
        overBefore: 'suggested',
      }) + '\n',
      'utf8',
    );

    const run = runScript(budgetScript, home);
    assert.equal(run.status, 0, run.stderr || run.stdout);
    const report = JSON.parse(run.stdout);
    assert.equal(report.total, 0, 'empty store has no entries');
    assert.equal(report.compression.total, 1, 'audit event came from the copied audit.jsonl');
    assert.equal(report.compression.budgetTriggered, 1);
    assert.equal(report.compression.withOutcome, 0);
    assert.ok(Math.abs(report.compression.meanShrink - 0.2) < 1e-9, String(report.compression.meanShrink));
    assert.equal(report.verdicts.compression, 'PENDING');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

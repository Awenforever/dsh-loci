import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { approvalTokenFor, planVerifyRun, VERIFY_ALLOWLIST } from '../../src/host/verify-cmd-policy.js';
import { executeApprovedVerifyCmd } from '../../src/host/verify-cmd-run.js';

/**
 * Round 292 (8.6.237) — verify-run must not reach the executor for a procedure whose event-time interval is not current.
 *
 * Observed on the 8.6.236 source: verify-preview, recall, indexEntries and procedure-tree treat an expired procedure
 * (validTo <= now) or a not-yet-valid one (validFrom > now) as not current, but planVerifyRun inspected only
 * archivedAt / deletedAt / status / quarantine flags. Given an allowlisted id and its matching per-command token, an
 * expired or future-valid procedure row returned `ready_for_executor` (and the CLI verify-run loaded only
 * { id, title, verifyCmd, flags }, so the policy never saw the interval).
 *
 * The fix checks validTo / validFrom in planVerifyRun (options.now, falling back to the wall clock), forwards a Store
 * clock through executeApprovedVerifyCmd (request.now / options.now), and makes the CLI verify-run carry the row's
 * interval and the Store clock to the policy.
 */
const CLI = join(import.meta.dirname, '..', '..', 'scripts', 'cli.mjs');
const allowlisted = VERIFY_ALLOWLIST[3];

const procedureFields = (scopes, extra = {}) => ({
  scope: 'workspace',
  scopeKey: scopes.workspace,
  scopeLabel: scopes.labels.workspace,
  trustSource: 'tool',
  status: 'active',
  class: 'procedure',
  title: 'r292 verify procedure',
  body: 'r292 procedure body',
  goal: 'r292 verify goal',
  whenCondition: 'when r292 checks run',
  steps: ['first step', 'second step'],
  outcomeKey: 'r292 outcome',
  verifyCmd: 'node --check r292-file.js',
  evidence: 'observed r292 verify',
  ...extra,
});

function runCli(args, home) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('r292: policy and executor refuse expired / not-yet-valid procedures even with an allowlisted id and matching token', () => {
  const command = 'node --check r292-validity.js';
  const token = approvalTokenFor(command);
  const T = Date.now();
  const expired = { id: allowlisted, title: 'r292 expired procedure', verifyCmd: command, flags: [], status: 'active', validFrom: T - 10_000, validTo: T - 1_000 };
  const future = { id: allowlisted, title: 'r292 future procedure', verifyCmd: command, flags: [], status: 'active', validFrom: T + 100_000, validTo: null };
  for (const [label, row, pattern] of [['expired', expired, /expired/i], ['not-yet-valid', future, /not yet valid/i]]) {
    const plan = planVerifyRun(row, { approvedToken: token, now: T });
    assert.equal(plan.status, 'blocked_by_policy', label);
    assert.equal(plan.executed, false, label);
    assert.match(plan.reason, pattern, label);

    let calls = 0;
    const result = executeApprovedVerifyCmd(
      { procedure: row, approvedToken: token, now: T },
      { host: 'VALENTINES', runner: () => { calls += 1; return { status: 0, stdout: '', stderr: '' }; } },
    );
    assert.equal(calls, 0, `runner must never run for a ${label} procedure`);
    assert.equal(result.status, 'blocked_by_policy', label);
    assert.equal(result.executed, false, label);
    assert.match(result.reason, pattern, label);
  }

  const open = { id: allowlisted, title: 'r292 open procedure', verifyCmd: command, flags: [], status: 'active', validFrom: T - 10_000, validTo: null };
  assert.equal(planVerifyRun(open, { approvedToken: token, now: T }).status, 'ready_for_executor', 'an open-ended current procedure is still ready');
  assert.equal(planVerifyRun({ ...open, validTo: T + 100_000 }, { approvedToken: token, now: T }).status, 'ready_for_executor', 'a future validTo is still current');

  // Without an explicit clock the policy falls back to the wall clock: the same fixture rows are expired / not yet valid.
  assert.equal(planVerifyRun(expired, { approvedToken: token }).status, 'blocked_by_policy');
  assert.equal(planVerifyRun(future, { approvedToken: token }).status, 'blocked_by_policy');
});

test('r292: CLI verify-run refuses an expired allowlisted procedure as blocked_by_policy before consent or the host gate', () => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r292-verify-run-'));
  try {
    const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
    const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.236' });
    const scopes = resolveScopes({ sessionId: 'r292-verify-run', cwd: home });
    const now = Date.now();
    store.write(
      procedureFields(scopes, {
        id: allowlisted,
        title: 'r292 expired allowlisted procedure',
        validFrom: now - 10_000,
        validTo: now - 1_000,
      }),
    );
    store.close();

    const r = runCli(['verify-run', '--id', allowlisted, '--json'], home);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.status, 'blocked_by_policy');
    assert.equal(result.executed, false);
    assert.match(result.reason, /expired/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { approvalTokenFor, VERIFY_ALLOWLIST, VERIFY_EXECUTION_HOSTS } from '../../src/host/verify-cmd-policy.js';
import { executeApprovedVerifyCmd } from '../../src/host/verify-cmd-run.js';

/** Policy + runner unit tests. Invictus NEVER spawns a process here: every execution path uses an injected fake runner. */
const proc = { id: VERIFY_ALLOWLIST[0], title: 'demo', verifyCmd: 'node -e "console.log(1)"' };

test('approved allowlist is exactly the four user-approved read-only candidates and execution hosts are valentines only', () => {
  assert.deepEqual([...VERIFY_ALLOWLIST], ['m_01M82NWDJ70YHN01V8XW', 'm_01M85Q2ND21FJ6QJASPR', 'm_01M87FX19Q885XRE38R3', 'm_01M9TNX03F36RQ392DTF']);
  assert.deepEqual([...VERIFY_EXECUTION_HOSTS], ['VALENTINES']);
  const source = readFileSync('src/host/verify-cmd-run.js', 'utf8');
  assert.match(source, /const runner = options\.runner \?\? defaultRunner;/);
});

test('unapproved ids stay blocked_by_policy and the runner is never invoked', () => {
  let calls = 0;
  const result = executeApprovedVerifyCmd({ procedure: { id: 'm_other', title: 'x', verifyCmd: 'echo hi' }, approvedToken: 'x' }, { host: 'VALENTINES', runner: () => { calls += 1; } });
  assert.equal(result.status, 'blocked_by_policy');
  assert.equal(result.executed, false);
  assert.equal(calls, 0);
});

test('wrong or missing approval token stays awaiting_consent even on valentines', () => {
  let calls = 0;
  for (const token of [undefined, 'wrong-token']) {
    const result = executeApprovedVerifyCmd({ procedure: proc, approvedToken: token }, { host: 'VALENTINES', runner: () => { calls += 1; } });
    assert.equal(result.status, 'awaiting_consent');
    assert.equal(result.executed, false);
  }
  assert.equal(calls, 0);
});

test('an approved id with exact token is blocked_by_host on any host other than valentines', () => {
  let calls = 0;
  const result = executeApprovedVerifyCmd({ procedure: proc, approvedToken: approvalTokenFor(proc.verifyCmd) }, { host: 'INVICTUS', runner: () => { calls += 1; } });
  assert.equal(result.status, 'blocked_by_host');
  assert.equal(result.executed, false);
  assert.equal(calls, 0);
  assert.match(result.reason, /only on approved test host/);
});

test('on valentines with an injected fake runner the executor isolates cwd/env, caps output and reports observations only', () => {
  const seen = [];
  const fake = (command, opts) => {
    seen.push({ command, opts });
    return { status: 0, signal: null, stdout: 'ok token=supersecretvalue', stderr: '', error: null };
  };
  const result = executeApprovedVerifyCmd({ procedure: proc, approvedToken: approvalTokenFor(proc.verifyCmd) }, { host: 'VALENTINES', runner: fake });
  assert.equal(seen.length, 1);
  assert.equal(seen[0].command, proc.verifyCmd);
  assert.match(seen[0].opts.cwd, /dsh-loci-verify-/);
  assert.equal(result.executed, true);
  assert.equal(result.status, 'ran');
  assert.equal(result.audit.executed, true);
  assert.equal(result.audit.outcome, 'observed_exit_0');
  assert.equal(result.audit.exitCode, 0);
  assert.equal(result.audit.policyStatus, 'ready_for_executor');
  assert.equal(result.audit.recordedAt, null, 'nothing is persisted');
  assert.match(result.audit.stdout.text, /token=\[REDACTED\]/);
  assert.match(result.text, /NOT a pass\/fail verdict/);
  const failed = executeApprovedVerifyCmd({ procedure: proc, approvedToken: approvalTokenFor(proc.verifyCmd) }, { host: 'VALENTINES', runner: () => ({ status: 7, signal: null, stdout: '', stderr: 'boom', error: null }) });
  assert.equal(failed.audit.outcome, 'observed_exit_7');
  assert.equal(failed.audit.exitCode, 7);
});

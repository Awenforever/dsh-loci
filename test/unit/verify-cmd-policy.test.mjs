import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { approvalTokenFor, planVerifyRun, VERIFY_ALLOWLIST } from '../../src/host/verify-cmd-policy.js';

/** Pure approval-policy tests: no command is executed; the module has no execution capability at all. */
test('verify-cmd-policy never executes: no child_process, spawn/exec, fetch or filesystem writes', () => {
  const source = readFileSync('src/host/verify-cmd-policy.js', 'utf8');
  assert.doesNotMatch(source, /from\s+['"](?:node:)?child_process['"]/);
  assert.doesNotMatch(source, /\b(?:spawnSync|execSync|execFile|execFileSync|spawn|exec)\s*\(/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
  assert.doesNotMatch(source, /writeFileSync|appendFileSync|rmSync|unlinkSync/);
  assert.deepEqual([...VERIFY_ALLOWLIST], [], 'default allowlist is empty until the user explicitly approves candidates');
});

test('every real procedure is blocked_by_policy while the default allowlist is empty, even with a matching token', () => {
  const procedure = { id: 'm_demo', title: 'demo', verifyCmd: 'node --check example.js' };
  const token = approvalTokenFor(procedure.verifyCmd);
  const plan = planVerifyRun(procedure, { approvedToken: token });
  assert.equal(plan.status, 'blocked_by_policy');
  assert.equal(plan.executed, false);
  assert.match(plan.reason, /allowlist is empty/);
  assert.equal(plan.token, token);
});

test('with an explicit allowlist the gate still requires the exact per-command approval token', () => {
  const procedure = { id: 'm_demo', title: 'demo', verifyCmd: 'node --check example.js' };
  const token = approvalTokenFor(procedure.verifyCmd);
  const allowlist = ['m_demo'];
  assert.equal(planVerifyRun(procedure, { allowlist }).status, 'awaiting_consent');
  assert.equal(planVerifyRun(procedure, { allowlist, approvedToken: 'wrong-token' }).status, 'awaiting_consent');
  const other = planVerifyRun({ ...procedure, verifyCmd: 'node --check other.js' }, { allowlist, approvedToken: token });
  assert.equal(other.status, 'awaiting_consent', 'a token for a different command text must not authorize this one');
  const ready = planVerifyRun(procedure, { allowlist, approvedToken: token });
  assert.equal(ready.status, 'ready_for_executor');
  assert.equal(ready.executed, false, 'policy layer never executes; the executor is not implemented');
  assert.match(ready.reason, /not implemented yet — nothing was run/);
  assert.equal(planVerifyRun({ id: 'm_other', title: 'x', verifyCmd: 'x' }, { allowlist, approvedToken: token }).status, 'blocked_by_policy');
});

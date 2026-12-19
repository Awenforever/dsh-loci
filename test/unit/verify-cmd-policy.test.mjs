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
  assert.deepEqual([...VERIFY_ALLOWLIST], ['m_01M82NWDJ70YHN01V8XW', 'm_01M85Q2ND21FJ6QJASPR', 'm_01M87FX19Q885XRE38R3', 'm_01M9TNX03F36RQ392DTF'], 'only the four user-approved first-batch ids are allowlisted');
});

test('procedures outside the approved allowlist are blocked_by_policy, even with a matching token; an empty allowlist blocks everything', () => {
  const procedure = { id: 'm_demo', title: 'demo', verifyCmd: 'node --check example.js' };
  const token = approvalTokenFor(procedure.verifyCmd);
  const plan = planVerifyRun(procedure, { approvedToken: token });
  assert.equal(plan.status, 'blocked_by_policy');
  assert.equal(plan.executed, false);
  assert.match(plan.reason, /not in the user-approved allowlist/);
  assert.equal(plan.token, token);
  const emptyAllowlist = planVerifyRun({ id: VERIFY_ALLOWLIST[0], title: 'approved', verifyCmd: 'x' }, { allowlist: [], approvedToken: approvalTokenFor('x') });
  assert.equal(emptyAllowlist.status, 'blocked_by_policy');
  assert.match(emptyAllowlist.reason, /allowlist is empty/);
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
  assert.match(ready.reason, /caller may now request the isolated executor/);
  assert.equal(planVerifyRun({ id: 'm_other', title: 'x', verifyCmd: 'x' }, { allowlist, approvedToken: token }).status, 'blocked_by_policy');
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { AUDIT_LIMITS, boundForAudit, buildVerifyAuditSummary, redactSecrets, renderVerifyAuditSummary } from '../../src/host/verify-cmd-audit.js';

test('verify-cmd-audit is pure: no child_process/spawn/exec/fetch and no filesystem writes', () => {
  const source = readFileSync('src/host/verify-cmd-audit.js', 'utf8');
  assert.doesNotMatch(source, /from\s+['"](?:node:)?(?:child_process|fs)['"]/);
  assert.doesNotMatch(source, /\b(?:spawnSync|execSync|execFile|execFileSync|spawn|exec|fetch)\s*\(/);
  assert.doesNotMatch(source, /writeFileSync|appendFileSync/);
});

test('secret shapes are redacted and output is truncated with dropped counts', () => {
  assert.equal(redactSecrets('token ghp_abcdefgh12345678 and Authorization: Bearer abc.def.ghijklmnop'), 'token [REDACTED] and Authorization: Bearer [REDACTED]');
  assert.equal(redactSecrets('password = "hunter2secret"'), 'password = [REDACTED]');
  assert.match(redactSecrets('-----BEGIN RSA PRIVATE KEY-----\nMIIEow\n-----END RSA PRIVATE KEY-----'), /^\[REDACTED PRIVATE KEY\]$/);
  const bounded = boundForAudit(`${'x'.repeat(20)} token=supersecretvalue`, 20);
  assert.equal(bounded.truncated, true);
  assert.equal(bounded.text.length, 20);
  assert.ok(bounded.droppedChars > 0);
  assert.doesNotMatch(bounded.text, /supersecretvalue/);
});

test('a default summary is explicitly NOT RUN, deterministic for the same command, and never claims success', () => {
  const a = buildVerifyAuditSummary({ procedureId: 'm_demo', title: 'demo', command: 'node --check example.js' });
  const b = buildVerifyAuditSummary({ procedureId: 'm_demo', title: 'demo', command: 'node --check example.js' });
  assert.equal(a.executed, false);
  assert.equal(a.policyStatus, 'not_run');
  assert.equal(a.outcome, 'not_run');
  assert.equal(a.recordedAt, null);
  assert.equal(a.commandHash, b.commandHash);
  assert.equal(a.commandHash.length, 64);
  assert.equal(a.commandPreview.truncated, false);
  const text = renderVerifyAuditSummary(a);
  assert.match(text, /NOT a pass\/fail verdict/);
  assert.match(text, /executed=false/);
  assert.match(text, /outcome: not_run/);
  const other = buildVerifyAuditSummary({ procedureId: 'm_demo', command: 'node --check other.js' });
  assert.notEqual(other.commandHash, a.commandHash);
  const obs = buildVerifyAuditSummary({ procedureId: 'm_demo', command: 'x', executed: true, exitCode: 0, outcome: 'observed_exit_0', durationMs: 12.6, stdout: 'ok' });
  assert.equal(obs.outcome, 'observed_exit_0');
  assert.equal(obs.exitCode, 0);
  assert.equal(obs.durationMs, 13);
  assert.equal(obs.stdout.text, 'ok');
  assert.ok(AUDIT_LIMITS.stdoutChars > 0);
});

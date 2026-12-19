import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { buildVerifyAuditSummary } from '../../src/host/verify-cmd-audit.js';
import { appendVerifyAuditRecord, AUDIT_LOG_FILENAME, readVerifyAuditLog } from '../../src/host/verify-cmd-audit-log.js';

function withTempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loci-audit-log-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('audit log module is local file persistence only: no child_process, no network, no store access', () => {
  const source = readFileSync('src/host/verify-cmd-audit-log.js', 'utf8');
  assert.doesNotMatch(source, /from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\)/);
  assert.doesNotMatch(source, /\b(?:spawnSync|execSync|execFile|execFileSync|spawn|exec|fetch)\s*\(/);
  assert.doesNotMatch(source, /openDatabase|new\s+Store|memory\/loci|\.db\b/);
  assert.equal(AUDIT_LOG_FILENAME, 'verify-audit.jsonl');
});

test('only executed summaries are persisted; not-run/blocked ones are refused', (t) => {
  const dir = withTempDir(t);
  const file = join(dir, 'memory', 'loci', AUDIT_LOG_FILENAME);
  const notRun = buildVerifyAuditSummary({ procedureId: 'm_demo', title: 'demo', command: 'node --check a.js', executed: false, policyStatus: 'blocked_by_policy' });
  assert.throws(() => appendVerifyAuditRecord(file, notRun), /refusing to persist a summary that was not executed/);
  assert.throws(() => appendVerifyAuditRecord(file, { hello: 'world' }), /not a verifyCmd audit summary/);
  const executed = buildVerifyAuditSummary({ procedureId: 'm_demo', title: 'demo', command: 'node --check a.js', executed: true, policyStatus: 'ready_for_executor', outcome: 'observed_exit_0', exitCode: 0, durationMs: 12, isolation: 'fresh-temp-cwd + minimal-env + timeout + no-persistence', stdout: 'ok token=supersecretvalue' });
  const saved = appendVerifyAuditRecord(file, executed, { now: Date.UTC(2026, 11, 20, 4, 40, 0) });
  assert.equal(saved.recordedAt, '2026-12-20T04:40:00.000Z');
  assert.equal(saved.record.recordedAt, '2026-12-20T04:40:00.000Z');
  assert.equal(saved.record.executed, true);
  assert.match(saved.record.stdout.text, /token=\[REDACTED\]/);
  const lines = readFileSync(file, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).kind, 'dsh-loci.verify-run-audit');
});

test('reading appends returns records in order, tolerates malformed lines and supports last-N', (t) => {
  const dir = withTempDir(t);
  const file = join(dir, 'audit.jsonl');
  assert.deepEqual(readVerifyAuditLog(file), []);
  for (const id of ['m_a', 'm_b', 'm_c']) {
    const summary = buildVerifyAuditSummary({ procedureId: id, command: `echo ${id}`, executed: true, outcome: 'observed_exit_0', exitCode: 0 });
    appendVerifyAuditRecord(file, summary, { now: Date.UTC(2026, 11, 20, 4, 40, 0) });
  }
  writeFileSync(file, `${readFileSync(file, 'utf8')}not-json\n{"kind":"other"}\n`, 'utf8');
  assert.deepEqual(readVerifyAuditLog(file).map((r) => r.procedureId), ['m_a', 'm_b', 'm_c']);
  assert.deepEqual(readVerifyAuditLog(file, { limit: 2 }).map((r) => r.procedureId), ['m_b', 'm_c']);
  assert.deepEqual(readVerifyAuditLog(file, { limit: 99 }).map((r) => r.procedureId), ['m_a', 'm_b', 'm_c']);
});

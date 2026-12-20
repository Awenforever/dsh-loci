/**
 * verifyCmd audit summary — pure builder for the bounded, redacted record an isolated run would leave behind
 * (RFC §8.2 item 5, 2026-12-20).
 *
 * NO execution and NO persistence here: no child_process, no fetch, no filesystem writes. Callers hand in an already
 * collected observation (or a policy refusal) and get a plain JSON-serializable summary plus a text rendering. The
 * default is `executed: false`, `policyStatus: 'not_run'` — building a summary never makes a command look as if it
 * had run. Output text is redacted for common secret shapes and truncated to fixed caps before hashing/recording.
 *
 * @module dsh-loci/verify-cmd-audit
 */
import { createHash } from 'node:crypto';

export const AUDIT_LIMITS = Object.freeze({ commandChars: 200, stdoutChars: 2000, stderrChars: 2000 });
export const AUDIT_SCHEMA = 1;

/** Redact common secret shapes from free text. Conservative: only well-known shapes, never a guarantee. */
export function redactSecrets(text) {
  return String(text ?? '')
    .replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[REDACTED PRIVATE KEY]')
    .replace(/\b(?:sk|ghp|gho|ghs|github_pat|xox[bp]|AKIA|ASIA)[A-Za-z0-9_\-]{8,}\b/g, '[REDACTED]')
    .replace(/\b(password|passwd|secret|token|api[_-]?key)\b(\s*[:=]\s*)(?:"[^"]*"|'[^']*'|\S+)/gi, '$1$2[REDACTED]')
    .replace(/\b(Bearer)\s+[A-Za-z0-9._\-]{8,}/gi, '$1 [REDACTED]');
}

/** Redact, then truncate to `max` characters and report how much was dropped. */
export function boundForAudit(text, max = AUDIT_LIMITS.stdoutChars) {
  const original = String(text ?? '');
  const redacted = redactSecrets(original);
  if (redacted.length <= max) return { text: redacted, truncated: false, originalChars: original.length };
  return { text: redacted.slice(0, max), truncated: true, originalChars: original.length, droppedChars: redacted.length - max };
}

/**
 * Build a bounded audit summary. Never executes anything.
 * @param run - `{procedureId, title?, command?, executed?, policyStatus?, outcome?, exitCode?, signal?, timedOut?,
 *   durationMs?, cwd?, isolation?, stdout?, stderr?}`; `outcome`/'exitCode' are only whatever the caller observed.
 */
export function buildVerifyAuditSummary(run = {}) {
  const command = String(run.command ?? '');
  const stdout = boundForAudit(run.stdout ?? '', AUDIT_LIMITS.stdoutChars);
  const stderr = boundForAudit(run.stderr ?? '', AUDIT_LIMITS.stderrChars);
  const executed = run.executed === true;
  return {
    kind: 'dsh-loci.verify-run-audit',
    schema: AUDIT_SCHEMA,
    procedureId: typeof run.procedureId === 'string' ? run.procedureId : null,
    title: typeof run.title === 'string' ? redactSecrets(run.title).slice(0, 160) : null,
    commandHash: command.length > 0 ? createHash('sha256').update(command, 'utf8').digest('hex') : null,
    commandPreview: command.length > 0 ? boundForAudit(command, AUDIT_LIMITS.commandChars) : null,
    executed,
    policyStatus: typeof run.policyStatus === 'string' ? run.policyStatus : executed ? 'observed' : 'not_run',
    outcome: typeof run.outcome === 'string' ? run.outcome : executed ? 'unknown' : 'not_run',
    exitCode: Number.isInteger(run.exitCode) ? run.exitCode : null,
    signal: typeof run.signal === 'string' ? run.signal : null,
    timedOut: run.timedOut === true,
    durationMs: Number.isFinite(run.durationMs) && run.durationMs >= 0 ? Math.round(run.durationMs) : null,
    cwd: typeof run.cwd === 'string' ? redactSecrets(run.cwd).slice(0, 240) : null,
    isolation: typeof run.isolation === 'string' ? run.isolation : 'none',
    // Read-only dependencies staged into the throw-away cwd for this run (names only; empty for ordinary runs).
    stagedDependencies: Array.isArray(run.stagedDependencies) ? run.stagedDependencies.filter((name) => typeof name === 'string').slice(0, 8) : [],
    stdout,
    stderr,
    recordedAt: null,
    note: 'audit summary only; not persisted; exit status never changes memory state or trust (RFC §8.2 item 7)',
  };
}

/** Text rendering of a built summary for CLI/log output. Nothing here executes. */
export function renderVerifyAuditSummary(summary) {
  const s = summary ?? {};
  const lines = [
    `verify audit summary (NOT a pass/fail verdict): ${s.procedureId ?? '(no procedure)'} · executed=${s.executed === true}`,
    `policy: ${s.policyStatus ?? 'not_run'} · outcome: ${s.outcome ?? 'not_run'} · isolation: ${s.isolation ?? 'none'}`,
    s.commandHash ? `command sha256: ${s.commandHash}` : 'command sha256: —',
    ...(Array.isArray(s.stagedDependencies) && s.stagedDependencies.length > 0 ? [`staged read-only deps: ${s.stagedDependencies.join(', ')}`] : []),
  ];
  if (s.exitCode !== null && s.exitCode !== undefined) lines.push(`exitCode: ${s.exitCode}${s.timedOut ? ' · timedOut' : ''}`);
  if (s.stdout && s.stdout.text) lines.push(`stdout${s.stdout.truncated ? ' (truncated)' : ''}: ${s.stdout.text}`);
  if (s.stderr && s.stderr.text) lines.push(`stderr${s.stderr.truncated ? ' (truncated)' : ''}: ${s.stderr.text}`);
  return lines.join('\n');
}

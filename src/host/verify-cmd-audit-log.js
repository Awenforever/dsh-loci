/**
 * verifyCmd audit log — opt-in append-only JSONL persistence for ACTUALLY EXECUTED isolated runs
 * (RFC §8.2 item 5, 2026-12-20 MVP increment).
 *
 * Scope and safety:
 * - Only executed audit summaries (`executed === true`, kind `dsh-loci.verify-run-audit`) are accepted; a not-run or
 *   blocked summary is refused, so "nothing ran" can never appear in the log as a run.
 * - Summaries were already redacted/bounded by verify-cmd-audit.js (command preview <=200 chars, stdout/stderr <=2000
 *   chars each, secrets redacted). Nothing here reads the store or executes anything; no child_process, no network.
 * - One JSON line per record: the summary plus `recordedAt` (ISO timestamp from options.now for determinism in tests).
 * - Reads tolerate malformed lines and ignore records of other shapes; `limit` returns the last N records.
 *
 * @module dsh-loci/verify-cmd-audit-log
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';

export const AUDIT_LOG_KIND = 'dsh-loci.verify-run-audit';
export const AUDIT_LOG_FILENAME = 'verify-audit.jsonl';

/** Append one executed audit summary to a JSONL file. Refuses non-executed summaries. Returns the record + path. */
export function appendVerifyAuditRecord(filePath, summary, options = {}) {
  if (typeof filePath !== 'string' || filePath.length === 0) throw new Error('audit log path is required');
  if (!summary || summary.kind !== AUDIT_LOG_KIND) throw new Error('not a verifyCmd audit summary');
  if (summary.executed !== true) throw new Error('refusing to persist a summary that was not executed');
  const recordedAt = new Date(options.now ?? Date.now()).toISOString();
  const record = { ...summary, recordedAt };
  mkdirSync(dirname(filePath), { recursive: true });
  appendFileSync(filePath, `${JSON.stringify(record)}\n`, 'utf8');
  return { path: filePath, recordedAt, record };
}

/** Read audit records (oldest first). Missing file → []. Malformed or foreign lines are skipped. */
export function readVerifyAuditLog(filePath, options = {}) {
  if (typeof filePath !== 'string' || !existsSync(filePath)) return [];
  const text = readFileSync(filePath, 'utf8');
  const records = [];
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue;
    try {
      const record = JSON.parse(line);
      if (record && record.kind === AUDIT_LOG_KIND && record.executed === true) records.push(record);
    } catch {
      /* tolerate a torn/corrupt line; nothing else is lost */
    }
  }
  const limit = Number.isInteger(options.limit) && options.limit > 0 ? options.limit : null;
  return limit === null ? records : records.slice(-limit);
}

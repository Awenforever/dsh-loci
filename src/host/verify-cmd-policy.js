/**
 * verifyCmd run policy — the approval gate that must be satisfied BEFORE any executor could ever run a stored command
 * (RFC §8.2 / §8.4, 2026-12-20).
 *
 * This module NEVER executes anything: no child_process, no fetch, no filesystem writes. It only answers "would a run
 * be allowed?" from three inputs: the procedure row, the user-approved allowlist, and the per-command approval token.
 *
 * Posture (updated 2026-12-20 after explicit user approval): VERIFY_ALLOWLIST holds ONLY the four first-batch local
 * read-only candidates the operator approved (#11, #14, #18, #41), and execution is further restricted to the
 * VALENTINES test host (see verify-cmd-run.js). Every other procedure stays blocked_by_policy. This policy module
 * itself never executes anything.
 *
 * @module dsh-loci/verify-cmd-policy
 */
import { createHash } from 'node:crypto';

/**
 * First-batch candidates explicitly approved by the user on 2026-12-20 (E102 audit numbering):
 * #11 m_01M82NWDJ70YHN01V8XW, #14 m_01M85Q2ND21FJ6QJASPR, #18 m_01M87FX19Q885XRE38R3, #41 m_01M9TNX03F36RQ392DTF.
 * Local read-only inline checks only (app.asar header parse / semver check). Do not extend without explicit approval.
 */
export const VERIFY_ALLOWLIST = Object.freeze([
  'm_01M82NWDJ70YHN01V8XW',
  'm_01M85Q2ND21FJ6QJASPR',
  'm_01M87FX19Q885XRE38R3',
  'm_01M9TNX03F36RQ392DTF',
]);

/** Hosts on which real verifyCmd execution is allowed. User instruction: only the valentines test box. */
export const VERIFY_EXECUTION_HOSTS = Object.freeze(['VALENTINES']);

/** Short, deterministic token for "I approve exactly this command text in this run". */
export function approvalTokenFor(command) {
  return createHash('sha256').update(String(command ?? ''), 'utf8').digest('hex').slice(0, 16);
}

/**
 * Plan (never execute) a verifyCmd run for one procedure.
 * @param procedure - `{id, title, verifyCmd|verify_cmd}`.
 * @param options - `{allowlist?, approvedToken?}`.
 * @returns `{status, id, title, token, executed:false, reason}` where status is one of
 *   `blocked_by_policy` | `awaiting_consent` | `ready_for_executor`.
 */
export function planVerifyRun(procedure, options = {}) {
  const allowlist = Array.isArray(options.allowlist) ? options.allowlist : VERIFY_ALLOWLIST;
  const id = typeof procedure?.id === 'string' ? procedure.id : '';
  const title = typeof procedure?.title === 'string' ? procedure.title : '';
  const command = procedure?.verifyCmd ?? procedure?.verify_cmd ?? '';
  const token = approvalTokenFor(command);
  const base = { id, title, token, executed: false, commandPresent: typeof command === 'string' && command.trim().length > 0 };
  if (id === '' || !base.commandPresent) {
    return { ...base, status: 'blocked_by_policy', reason: 'procedure id and a stored command are required' };
  }
  if (!allowlist.includes(id)) {
    return {
      ...base,
      status: 'blocked_by_policy',
      reason: allowlist.length === 0
        ? 'no verifyCmd execution has been approved for any procedure (allowlist is empty)'
        : 'this procedure id is not in the user-approved allowlist',
    };
  }
  if (typeof options.approvedToken !== 'string' || options.approvedToken.length === 0) {
    return { ...base, status: 'awaiting_consent', reason: `explicit per-run consent required: --approve ${token}` };
  }
  if (options.approvedToken !== token) {
    return { ...base, status: 'awaiting_consent', reason: 'approval token does not match this command text' };
  }
  return {
    ...base,
    status: 'ready_for_executor',
    reason: 'allowlist entry and per-command approval match; caller may now request the isolated executor on an approved test host',
  };
}

/**
 * verifyCmd run policy — the approval gate that must be satisfied BEFORE any executor could ever run a stored command
 * (RFC §8.2 / §8.4, 2026-12-20).
 *
 * This module NEVER executes anything: no child_process, no fetch, no filesystem writes. It only answers "would a run
 * be allowed?" from three inputs: the procedure row, the user-approved allowlist, and the per-command approval token.
 *
 * Default posture: VERIFY_ALLOWLIST is EMPTY. Until the operator explicitly approves specific procedure ids (and the
 * project wires a real isolated executor), every real verifyCmd is blocked_by_policy. Even when both the allowlist and
 * token match, the status is `ready_for_executor` and `executed` is always false here — the executor does not exist yet.
 *
 * @module dsh-loci/verify-cmd-policy
 */
import { createHash } from 'node:crypto';

/** User-approved procedure ids allowed to run. Intentionally empty until the user explicitly approves candidates. */
export const VERIFY_ALLOWLIST = Object.freeze([]);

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
    reason: 'allowlist entry and per-command approval match; the isolated executor is not implemented yet — nothing was run',
  };
}

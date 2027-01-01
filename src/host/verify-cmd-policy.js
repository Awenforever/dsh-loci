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

/**
 * Dependency staging (user decision 2026-12-20 12:41, option (a) for #41): the isolated runner's fresh empty cwd has
 * no node_modules, so #41's semver check needs a READ-ONLY copy of the `semver` package staged into that cwd before
 * execution. Only these exact package names are staged, only for these allowlisted ids; nothing else is installed, no
 * network is used, and the source directory is never written (the runner copies it into the throw-away temp cwd).
 */
export const VERIFY_STAGE_PACKAGES = Object.freeze({
  m_01M9TNX03F36RQ392DTF: Object.freeze(['semver']),
});

/** Pinned versions for staged packages: the runner refuses a source package whose name/version does not match. */
export const VERIFY_STAGED_PACKAGE_VERSIONS = Object.freeze({ semver: '7.7.3' });

/** Packages that may be staged for one procedure id (only while it is in the effective allowlist). */
export function stagedPackagesFor(procedureId, allowlist = VERIFY_ALLOWLIST) {
  if (!Array.isArray(allowlist) || !allowlist.includes(procedureId)) return [];
  const names = VERIFY_STAGE_PACKAGES[procedureId];
  return Array.isArray(names) ? [...names] : [];
}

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
  // 8.6.195: archived / deleted / inactive rows are not runnable procedures. Archiving keeps status 'active' and
  // valid_to NULL, and a direct caller may hand in a row without the CLI's own class/status filter, so the policy is
  // the single gate that must refuse these here.
  const archived = procedure?.archivedAt ?? procedure?.archived_at;
  if (archived !== undefined && archived !== null) {
    return { ...base, status: 'blocked_by_policy', reason: 'this procedure is archived; restore it before requesting verifyCmd execution' };
  }
  const deleted = procedure?.deletedAt ?? procedure?.deleted_at;
  if ((deleted !== undefined && deleted !== null) || (typeof procedure?.status === 'string' && procedure.status !== 'active')) {
    return { ...base, status: 'blocked_by_policy', reason: 'this procedure is not active; verifyCmd execution requires an active, non-archived, non-deleted procedure' };
  }
  // 8.6.237 (round 292): the event-time interval is part of "currently valid" (same contract as verify-preview,
  // recall, indexEntries and procedure-tree). An expired procedure (valid_to <= now) or a not-yet-valid one
  // (valid_from > now) is not runnable even when its id is allowlisted and the token matches. Direct callers may hand
  // in a row that skipped the CLI's own interval filter, so the policy enforces it here; callers with a Store clock
  // pass it as options.now (falling back to the wall clock).
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const validTo = procedure?.validTo ?? procedure?.valid_to;
  if (typeof validTo === 'number' && Number.isFinite(validTo) && validTo <= now) {
    return { ...base, status: 'blocked_by_policy', reason: 'this procedure has expired; verifyCmd execution requires a currently valid procedure' };
  }
  const validFrom = procedure?.validFrom ?? procedure?.valid_from;
  if (typeof validFrom === 'number' && Number.isFinite(validFrom) && validFrom > now) {
    return { ...base, status: 'blocked_by_policy', reason: 'this procedure is not yet valid; verifyCmd execution requires a currently valid procedure' };
  }
  // 8.6.206 (round 259): a procedure withheld by the quarantine gate (instruction-like / index-echo flags) is not
  // runnable either. The gate keeps that text out of recall and injection until a person releases it; reaching the
  // executor through verify-run without that release would let withheld content drive execution. Accept the flags as
  // an array (store entries) or as the raw JSON column text (direct DB rows).
  const rawFlags = procedure?.flags ?? procedure?.flags_json;
  let flags = [];
  if (Array.isArray(rawFlags)) flags = rawFlags;
  else if (typeof rawFlags === 'string') {
    try {
      const parsed = JSON.parse(rawFlags);
      if (Array.isArray(parsed)) flags = parsed;
    } catch {
      /* an unreadable flags column withholds nothing extra; the other gates still apply */
    }
  }
  if (flags.includes('instruction-like') || flags.includes('index-echo')) {
    return { ...base, status: 'blocked_by_policy', reason: 'this procedure is withheld by the quarantine gate; release it before requesting verifyCmd execution' };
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

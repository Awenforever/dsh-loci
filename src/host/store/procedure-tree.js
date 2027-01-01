/**
 * Procedure tree — empirical-prior first version (v0, 2026-12-20).
 *
 * The storage already carries the four coordinates of a procedure: `goal`, optional `when`, ordered `steps`, and an
 * observable `outcomeKey`. This module turns those rows into the tree they already describe:
 *
 *   goal
 *     ├─ branch A: when → steps → outcomeKey
 *     └─ branch B: when → steps → outcomeKey
 *
 * Branches under one goal are the places where a procedure split ("分道扬镳": same goal, different condition/route).
 * Two branches under the same goal sharing the same normalized outcome are interchangeable alternatives
 * ("殊途同归"): if one stops working, the other reaches the same observable end state.
 *
 * What this v0 does NOT do: it does not invent branch relationships, rewrite procedures, or auto-split a row. The
 * model records another procedure under the same goal with its own `when`/`steps`/`outcomeKey`; this module only
 * presents the resulting tree deterministically. Grouping is a provisional lexical normalization (NFKC, trim,
 * collapse whitespace, lowercase) — semantic equivalence is the model's judgement, not this module's.
 *
 * @module dsh-loci/store/procedure-tree
 */

import { cleanText } from '../inject/sanitize.js';

/** Lexical normalization for tree grouping. Deliberately conservative: no stemming or synonyms. */
export function normalizeTreeKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function parseSteps(value) {
  if (Array.isArray(value)) return value.map((step) => String(step));
  if (typeof value !== 'string' || value.trim() === '') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed.map((step) => String(step)) : [];
  } catch {
    return [];
  }
}

/**
 * 8.6.81: flags the store treats as quarantine — the entry stays `active` but is withheld from the model until a
 * person releases it (same names as `QUARANTINE_FLAGS` in store.js; duplicated so this module stays dependency-free).
 * A withheld procedure is not "in use": showing its title/when/outcome in the live branch block beside a readable
 * sibling would hand the model the very text the gate keeps out of recall and injection.
 */
const QUARANTINE_FLAGS = Object.freeze(['instruction-like', 'index-echo']);

/** True when a row's `flags` (JSON text, array, or anything else) names a quarantine flag. */
function isWithheld(row) {
  const raw = row?.flags;
  if (raw === null || raw === undefined) return false;
  let flags = raw;
  if (typeof raw === 'string') {
    try {
      flags = JSON.parse(raw);
    } catch {
      return false;
    }
  }
  return Array.isArray(flags) && flags.some((flag) => QUARANTINE_FLAGS.includes(flag));
}

/**
 * Build a deterministic forest from procedure rows (plain objects as returned by Store.get / SQL).
 * Unknown/missing goal is kept under an explicit placeholder root rather than dropped.
 * 8.6.81: rows carrying a quarantine flag (`instruction-like`, `index-echo`) are skipped — same set the store
 * withholds from recall; a plain row without `flags` is unaffected.
 */
export function buildProcedureForest(entries) {
  const roots = new Map();
  let procedureCount = 0;
  const ordered = [...(entries ?? [])].sort((a, b) => String(a.id).localeCompare(String(b.id)));
  for (const row of ordered) {
    if (isWithheld(row)) continue;
    procedureCount += 1;
    const goal = row.goal === null || row.goal === undefined ? '' : String(row.goal).trim();
    const goalKey = normalizeTreeKey(goal) || '(missing goal)';
    if (!roots.has(goalKey)) {
      roots.set(goalKey, { goal: goal || '(missing goal)', goalKey, branches: [], outcomeIndex: new Map() });
    }
    const root = roots.get(goalKey);
    const outcome = row.outcomeKey ?? row.outcome_key ?? null;
    const outcomeKeyNorm = normalizeTreeKey(outcome);
    const branch = {
      id: row.id,
      revision: row.revision ?? null,
      title: row.title ?? '',
      when: row.whenCondition ?? row.when_condition ?? null,
      outcomeKey: outcome === '' ? null : outcome,
      outcomeKeyNorm: outcomeKeyNorm || null,
      steps: parseSteps(row.steps),
      verifyCmd: row.verifyCmd ?? row.verify_cmd ?? null,
      verifyState: 'not_run',
      scopeKey: row.scopeKey ?? row.scope_key ?? null,
    };
    root.branches.push(branch);
    if (outcomeKeyNorm) {
      if (!root.outcomeIndex.has(outcomeKeyNorm)) {
        root.outcomeIndex.set(outcomeKeyNorm, { outcomeKey: outcome, outcomeKeyNorm, procedureIds: [] });
      }
      root.outcomeIndex.get(outcomeKeyNorm).procedureIds.push(row.id);
    }
  }

  const forest = [];
  let multiBranchGoalCount = 0;
  let interchangeableGroupCount = 0;
  let interchangeableProcedureCount = 0;
  for (const root of roots.values()) {
    root.branches.sort((a, b) => String(a.when ?? '').localeCompare(String(b.when ?? ''), 'en') || String(a.id).localeCompare(String(b.id)));
    const outcomes = [...root.outcomeIndex.values()].map((group) => {
      const interchangeable = group.procedureIds.length > 1;
      if (interchangeable) {
        interchangeableGroupCount += 1;
        interchangeableProcedureCount += group.procedureIds.length;
      }
      return { outcomeKey: group.outcomeKey, outcomeKeyNorm: group.outcomeKeyNorm, procedureIds: group.procedureIds, interchangeable };
    });
    outcomes.sort((a, b) => a.outcomeKeyNorm.localeCompare(b.outcomeKeyNorm));
    if (root.branches.length > 1) multiBranchGoalCount += 1;
    forest.push({
      goal: root.goal,
      goalKey: root.goalKey,
      multiBranch: root.branches.length > 1,
      branches: root.branches,
      outcomes,
    });
  }
  forest.sort((a, b) => a.goalKey.localeCompare(b.goalKey));
  return {
    version: 1,
    procedureCount,
    goalCount: forest.length,
    multiBranchGoalCount,
    interchangeableGroupCount,
    interchangeableProcedureCount,
    roots: forest,
  };
}

/**
 * Read the procedures currently in use from a Store's SQLite handle and build the forest; read-only.
 *
 * "In use" excludes what other retrieval surfaces exclude: superseded/closed rows (`valid_to`), rows not `active`
 * (soft-deleted), archived rows (`archived_at`), and quarantined rows (`instruction-like` / `index-echo` flags —
 * 8.6.81). An archived procedure is one a person deliberately set aside ("I know this exists and I am not using it");
 * a quarantined one is withheld from the model by the store's gate until a person releases it. Listing either as a
 * live branch would present a retired route as current or print withheld text beside a readable sibling.
 * Unarchiving / releasing the quarantine brings the branch back on the next read — this function only reads.
 */
export function readProcedureForest(db, options = {}) {
  // 8.6.185: an explicit empty array means the caller can read no scopes; it must stay closed. Treating it as
  // "no filter" made GET /api/loci/procedure-tree?scope=session (or global/project) return every scope's procedures
  // whenever that kind had no stored keys (adminScopeKeys returns []). Omitted / non-array scopeKeys still means
  // the store-wide view used by the CLI `procedure-tree` and by store-backed callers without a scope filter.
  if (Array.isArray(options.scopeKeys) && options.scopeKeys.length === 0) return buildProcedureForest([]);
  const scopeKeys = Array.isArray(options.scopeKeys) ? options.scopeKeys : null;
  const scopeClause = scopeKeys ? ` AND m.scope_key IN (${scopeKeys.map(() => '?').join(', ')})` : '';
  // Round 287 (8.6.232) + 8.6.243 (round 298): a procedure is live now when its event-time interval covers now
  // (valid_from <= now AND (valid_to IS NULL OR valid_to > now)), matching indexEntries / ruleEntries / search;
  // callers pass the store's clock as `now`.
  const now = Number.isFinite(options.now) ? options.now : Date.now();
  const rows = db
    .prepare(
      `SELECT m.id, m.revision, m.title, m.goal, m.when_condition, m.outcome_key, m.steps, m.verify_cmd,
              m.scope_key, m.flags
       FROM memory m
        WHERE m.class = 'procedure' AND m.status = 'active' AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ? AND m.archived_at IS NULL
         AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
         AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'${scopeClause}
       ORDER BY m.ord ASC`,
    )
    .all(now, now, ...(scopeKeys ?? []));
  return buildProcedureForest(rows);
}

/**
 * Render arbitrary stored metadata as one printable outline fragment. 8.6.165: `goal`, `when`, `outcomeKey` and
 * `steps` are stored as supplied (only title/body/evidence pass through prepareForStorage), and the outline used to
 * print them raw. A step, goal or condition containing a newline or an ANSI escape therefore broke the outline into
 * attacker-chosen lines or drove the operator's terminal. Observed on the 8.6.164 source with
 * probe-proctree-outline-r214.mjs (pure functions, no store/files): one procedure with control characters/newlines in
 * title, goal, when, outcome and steps, and an emoji after 59 ASCII characters in a step. The outline contained ESC
 * (`contains_esc: true`), 10 lines instead of the 5 structural lines (`line_count: 10`, `fake_lines_present: true`:
 * FAKE title / goal2 / fake line / fake outcome / line2 all appeared as text), and one lone high surrogate from the
 * raw UTF-16 `slice(0, 60)` (`lone_surrogates: 1`, `emoji_kept: false`). `cleanText` already turns C0/C1 controls into
 * spaces and drops bidi/format characters; ANSI CSI sequences are removed first so no harmless `[31m` leftovers
 * remain, and all whitespace is folded to single spaces so one fragment stays on one line.
 */
export function outlineFragment(value) {
  return cleanText(String(value ?? '').replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, ''), Number.MAX_SAFE_INTEGER)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Keep up to maxCodePoints whole code points (never split a surrogate pair); a clipped fragment gains an ellipsis. */
function clipOutline(fragment, maxCodePoints) {
  const points = Array.from(fragment);
  if (points.length <= maxCodePoints) return fragment;
  return `${points.slice(0, maxCodePoints).join('')}…`;
}

/** Human-readable outline for CLI/tests; never mutates. */
export function formatProcedureForest(forest) {
  const lines = [];
  lines.push(
    `procedures ${forest.procedureCount} · goals ${forest.goalCount} · multi-branch goals ${forest.multiBranchGoalCount} · interchangeable groups ${forest.interchangeableGroupCount}`,
  );
  for (const root of forest.roots) {
    lines.push(`goal: ${outlineFragment(root.goal)}${root.multiBranch ? `  (${root.branches.length} branches)` : ''}`);
    for (const branch of root.branches) {
      const when = outlineFragment(branch.when) || '(unconditional)';
      const outcome = outlineFragment(branch.outcomeKey) || '(none)';
      lines.push(`  ├─ ${branch.id} rev ${branch.revision ?? '?'} · when: ${when} · outcome: ${outcome} · verify: not run`);
      lines.push(`  │   ${outlineFragment(branch.title)}`);
      if (branch.steps.length > 0) {
        const preview = branch.steps.map((step) => clipOutline(outlineFragment(step), 60)).join(' → ');
        lines.push(`  │   steps: ${branch.steps.length} · ${clipOutline(preview, 240)}`);
      }
    }
    for (const group of root.outcomes) {
      if (group.interchangeable) lines.push(`  ⇄ interchangeable outcome "${outlineFragment(group.outcomeKey)}": ${group.procedureIds.join(', ')}`);
    }
  }
  return lines.join('\n');
}

/**
 * Branch context for ONE procedure against an already-built forest: the live branches under its normalized goal,
 * with this procedure marked and the other branches that share its normalized outcome flagged as interchangeable.
 * Pure; the forest is produced by `readProcedureForest` (or passed directly by tests).
 *
 * If the procedure is not among the live branches (archived, soft-deleted, closed or withheld) the goal's live
 * branches are still reported — "here is what is still in use under this goal" — with `entryListed: false`.
 */
export function branchContextFromForest(forest, entry) {
  if (entry?.class !== 'procedure') return null;
  const goalKey = normalizeTreeKey(entry.goal);
  if (goalKey === '') return null;
  const root = (forest?.roots ?? []).find((item) => item.goalKey === goalKey);
  const branches = root?.branches ?? [];
  const ownOutcome = normalizeTreeKey(entry.outcomeKey ?? '');
  const ownGroup = ownOutcome === '' ? undefined : root?.outcomes.find((group) => group.outcomeKeyNorm === ownOutcome);
  const interchangeable = ownGroup?.interchangeable === true;
  return {
    goal: root?.goal ?? String(entry.goal ?? '').trim(),
    goalKey,
    entryListed: branches.some((branch) => branch.id === entry.id),
    branches: branches.map((branch) => ({
      id: branch.id,
      revision: branch.revision,
      title: branch.title,
      when: branch.when,
      outcomeKey: branch.outcomeKey,
      current: branch.id === entry.id,
      interchangeable: interchangeable && branch.outcomeKeyNorm === ownOutcome,
    })),
    interchangeableOutcome: interchangeable ? { outcomeKey: ownGroup.outcomeKey, procedureIds: [...ownGroup.procedureIds] } : null,
  };
}

/** Read the live forest (within the caller's readable scopes) and build the branch context for one procedure. */
export function procedureBranchContext(store, entry, options = {}) {
  if (entry?.class !== 'procedure') return null;
  if (normalizeTreeKey(entry.goal) === '') return null;
  const now = Number.isFinite(options.now) ? options.now : (typeof store.now === 'function' ? store.now() : Date.now());
  return branchContextFromForest(readProcedureForest(store.db, { ...options, now }), entry);
}

/**
 * Render a branch context as a few model-readable lines. `safe` lets the host pass its `renderSafe` sanitizer; the
 * MCP facade and the CLI pass the default (identity). Text only — never executes anything.
 *
 * 8.6.166: whatever `safe` does, each rendered field is then passed through `outlineFragment` (whitespace folded to
 * one line, remaining ANSI CSI / C0-C1 controls dropped). `when` and `outcomeKey` are stored as supplied, and even the
 * host's `renderSafe` only strips control characters — it keeps newlines. Observed on the 8.6.165 source with
 * probe-proctree-branchlines-r215.mjs (pure function, no store/files): a hovered branch with when "staging\nfake when"
 * and outcome "done ESC[31m\nfake outcome" made the default (CLI `loci get` and MCP `loci_get`) output a 3-entry array
 * that joined to 5 lines and still contained ESC; with the host's renderSafe the ESC was gone but the joined output was
 * still 5 lines with the injected "fake when" / "fake outcome" lines. Healthy fields read exactly as before.
 */
export function formatProcedureBranchLines(context, safe = (value) => String(value)) {
  if (!context) return [];
  const list = Array.isArray(context.branches) ? context.branches : [];
  const lines = [];
  if (list.length === 0) {
    lines.push(context.entryListed ? 'branches under this goal (in use): this is the only live branch' : 'other live branches under the same goal (in use): none');
  } else if (context.entryListed) {
    lines.push(list.length === 1 ? 'branches under this goal (in use): this is the only live branch' : `branches under this goal (in use): ${list.length}`);
  } else {
    lines.push(`other live branches under the same goal (in use): ${list.length}`);
  }
  for (const branch of list) {
    const when = branch.when ?? '(unconditional)';
    const outcome = branch.outcomeKey ?? '(none)';
    const field = (value) => outlineFragment(safe(value));
    if (branch.current) {
      lines.push(
        `  - this: when: ${field(when)} · outcome: ${field(outcome)}${branch.interchangeable ? ' · interchangeable with another live branch (same outcome)' : ''}`,
      );
    } else {
      lines.push(
        `  - ${branch.id}: when: ${field(when)} · outcome: ${field(outcome)}${branch.interchangeable ? ' · interchangeable with this (same outcome)' : ''} · title: ${field(branch.title)}`,
      );
    }
  }
  if (!context.entryListed) lines.push('  - (this procedure is not among the live branches now: archived, soft-deleted, closed or withheld)');
  return lines;
}

/**
 * The one-line branch hint used wherever a procedure is listed rather than opened: the host `loci_recall` renderer and
 * the MCP `loci_search` renderer (8.6.27). Null when there is nothing to point at — the entry is not itself a live
 * branch, or it is the only live branch under its goal. `id` is the id printed in the "loci_get <id>" pointer.
 */
export function formatProcedureBranchHint(context, id) {
  if (!context || context.entryListed !== true) return null;
  const live = Array.isArray(context.branches) ? context.branches : [];
  if (live.length <= 1) return null;
  const alternatives = live.filter((branch) => branch.current !== true && branch.interchangeable === true).length;
  const tail = `· loci_get ${id} lists them`;
  return alternatives > 0
    ? `branches: ${live.length} live under this goal · ${alternatives} interchangeable with this ${tail}`
    : `branches: ${live.length} live under this goal · no interchangeable alternative ${tail}`;
}

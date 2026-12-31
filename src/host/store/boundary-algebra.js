/**
 * Boundary algebra — empirical-prior first version (v0, 2026-12-20).
 *
 * The original MEMORY-V2 design named seven operations over boundaries:
 * synthesize, split, relax, tighten, merge (de-duplicate), resolve conflict, retire.
 * v0 makes them explicit model/user-driven operations over the existing `boundary` rows and Store primitives:
 * content (new title/body/constraint) always comes from the caller (content ownership stays with the model/user);
 * this module only records the structural move and provenance.
 *
 * Scope is deliberately explicit and small:
 * - `relax` / `tighten`: write a new revision with a weaker/stronger strength and wider/narrower exceptions.
 *   Evidence is carried from the current revision (we do not silently drop support).
 * - `merge`: reuse Store.merge for a redundant boundary (target survives, sources are superseded).
 * - `synthesize`: caller supplies the new combined boundary; it is created with `lineage.synthesizedFrom`, sources archived.
 * - `split`: caller supplies the child boundaries; they are created with `lineage.splitFrom`, parent archived.
 * - `resolve`: caller names the surviving boundary; the others are archived. Optional new title/body/constraint/strength/
 *   exceptions are written to the survivor as a revision first.
 * - `retire`: archive the boundary (reversible; not a hard delete).
 *
 * Approximations and boundaries, stated rather than hidden: `retire` uses archive (there is no separate retired
 * status); semantic equivalence/containment of natural-language constraints is NOT computed here. Every operation
 * requires a non-empty `reason`.
 *
 * Atomicity: since v0.2 (round 23) every operation — including the multi-entry `merge`, `synthesize`, `split` and
 * `resolve` — runs inside one SQLite transaction; the inner Store calls nest through savepoints, so a failure in a
 * later step rolls back the database work of the earlier steps (see the atomicity test in boundary-algebra.test.mjs).
 * The audit log is a separate append-only file, not part of that transaction: lines emitted by inner calls before a
 * later failure may already have been written there even though the rows were rolled back. Since v0.3 a `merge` patch
 * is validated up front (inside the transaction) before any source is superseded; since 8.6.42 (round 84) the
 * `synthesize` / `split` children are all validated before the first one is written. Since 8.6.43 (reviewer-r85 F3)
 * that validation runs the same `prepareForStorage` preparation `Store.write` runs (cleanText strips unsafe control
 * characters; under secretPolicy "reject" a high-confidence secret is refused), and the prepared values are what gets
 * written — so a child refused for a control-character-only title/body or a rejected secret is refused there too and
 * neither writes a row nor emits an audit line.
 *
 * Single-line exceptions (8.6.36, widened in 8.6.42): one exception is one line of text. Lists passed by callers are
 * normalized (trim, drop empties, de-duplicate, refuse CR/LF). Carried lists — relax/tighten with only a strength,
 * a resolve patch without `exceptions`, a merge inheriting its sources' list — are not rewritten here; the Store
 * refuses any boundary revision whose stored exceptions still contain a line break (see boundary-exceptions.js), so
 * an operation over a legacy row must pass an explicit single-line list to replace it.
 *
 * @module dsh-loci/store/boundary-algebra
 */

import { withTransaction } from './db.js';
import { SINGLE_LINE_EXCEPTIONS_MESSAGE, hasLineBreakExceptions } from './boundary-exceptions.js';
import { MemoryRejectedError } from './store.js';
import { prepareForStorage } from '../inject/sanitize.js';

export const STRENGTH_RANK = Object.freeze({ advisory: 1, soft: 2, hard: 3 });
export const BOUNDARY_OPERATIONS = Object.freeze(['synthesize', 'split', 'relax', 'tighten', 'merge', 'resolve', 'retire']);

function requireReason(reason) {
  const text = typeof reason === 'string' ? reason.trim() : '';
  if (!text) throw new Error('boundary operation requires a non-empty reason');
  return text.slice(0, 400);
}

/**
 * 8.6.208 (round 261): title and body passed to relax / tighten / merge / resolve must be strings. These operations
 * used to coerce with String(...) — `null` became the literal title "null", `123` became "123", an object became
 * "[object Object]" — and a null title/body in a resolve patch passed the non-empty check (String(null) is not empty),
 * wrote a revision and archived the losers while the survivor's text stayed unchanged. split / synthesize children
 * already require strings (validateChild). Trim only strings; refuse anything else before any write.
 */
function stringField(value, name) {
  if (typeof value !== 'string') throw new Error(`${name} must be a string`);
  return value.trim();
}

function getBoundary(store, id) {
  if (typeof id !== 'string' || id.length === 0) throw new Error('boundary id is required');
  const entry = store.get(id).entry;
  if (entry.class !== 'boundary') throw new Error(`${id} is ${entry.class ?? 'not a boundary'}; boundary algebra only applies to boundaries`);
  if (entry.status !== 'active') throw new Error(`${id} is not active`);
  // Archived boundaries are set aside (retired, synthesized into, split from, resolved away). They keep status
  // 'active', so the status check above does not catch them; an operation here would write revisions onto a boundary
  // nobody uses. Restore it first (store.archive(id, false) / panel Restore), then operate (round 70).
  if (entry.archivedAt !== null && entry.archivedAt !== undefined) {
    throw new Error(`${id} is archived; restore it before changing it with boundary algebra`);
  }
  // 8.6.207 (round 260): a boundary withheld by the quarantine gate (instruction-like / index-echo flags) is not
  // operable either. The gate keeps its text out of recall and injection until a person releases it; relax / tighten /
  // retire, or using it as a split/synthesize/merge source or a resolve winner/loser before that release, would write
  // revisions onto (or close) a boundary the store currently withholds. Release it first (panel Archive tab /
  // release-quarantine CLI / store.releaseQuarantine), then operate.
  const heldFlags = Array.isArray(entry.flags) ? entry.flags : [];
  if (heldFlags.includes('instruction-like') || heldFlags.includes('index-echo')) {
    throw new Error(`${id} is withheld by the quarantine gate; release it before changing it with boundary algebra`);
  }
  return entry;
}

function requireStrength(value, fallback) {
  if (value === undefined) return fallback;
  // Own properties only: `in` also accepts Object.prototype names such as "toString" or "constructor", which then hit
  // the SQLite CHECK constraint with a raw error instead of this message (8.6.32).
  if (typeof value !== 'string' || !Object.prototype.hasOwnProperty.call(STRENGTH_RANK, value)) {
    throw new Error('strength must be hard, soft or advisory');
  }
  return value;
}

function normalizeExceptions(list) {
  if (!Array.isArray(list)) throw new Error('exceptions must be an array of strings');
  // 8.6.210 (round 263): every item must be a string. The old `String(item).trim()` coerced non-strings into stored
  // text — null became "null", 123 became "123", true became "true", an object became "[object Object]" — across
  // relax / tighten (including addExceptions / removeExceptions), merge, resolve and the split / synthesize children.
  // The error message always said "array of strings" and the host tools / MCP write facade already refuse non-string
  // items; only boundary algebra coerced.
  if (list.some((item) => typeof item !== 'string')) throw new Error('exceptions must be an array of strings');
  // One exception is one line of text: the panel edits the list as a textarea (one per line) and splits on line breaks,
  // so a stored exception containing a line break could never round-trip — it silently became two exceptions on the next
  // submit (reviewer-r78 N4). Refuse line breaks in the one normalizer every operation uses (8.6.36), instead of
  // keeping a value the operator cannot see or edit faithfully.
  if (hasLineBreakExceptions(list)) {
    throw new Error(SINGLE_LINE_EXCEPTIONS_MESSAGE);
  }
  const values = list.map((item) => item.trim()).filter(Boolean);
  return [...new Set(values)];
}

function requireConstraint(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) throw new Error('constraint must not be empty');
  if (text.length > 300) throw new Error('constraint must be at most 300 characters');
  return text;
}

function evidenceQuote(entry) {
  return entry.evidence && typeof entry.evidence === 'object' ? entry.evidence : { quote: String(entry.evidence ?? '') };
}

function revisionPatch(entry, patch, lineageExtra, reason) {
  return {
    title: patch.title ?? entry.title,
    body: patch.body ?? entry.body,
    whenCondition: patch.constraint ?? entry.whenCondition,
    strength: patch.strength ?? entry.strength,
    exceptions: patch.exceptions ?? (Array.isArray(entry.exceptions) ? entry.exceptions : []),
    evidence: patch.evidence ?? evidenceQuote(entry),
    change: 'claim',
    lineage: { ...lineageExtra, operation: 'boundary-algebra' },
    revisionReason: reason,
  };
}

/**
 * Validate one new boundary from synthesize/split without writing anything (8.6.42). Every child is checked before
 * the first write, so a refused second child cannot leave a rolled-back first child in the audit file either.
 *
 * 8.6.43 (reviewer-r85 F3): the check used to stop at the algebra's own rules. Store.write then runs
 * prepareForStorage, which strips unsafe control characters (a title made only of them becomes empty) and refuses a
 * high-confidence secret under secretPolicy "reject" — those refusals fired only after an earlier child had been
 * written and audited. Run the very same preparation here with the store's live policy purely as a check, so every
 * child Store.write would refuse is refused up front and nothing is written or audited for it.
 *
 * 8.6.45 (reviewer-r87 F1): the check must NOT replace the values handed to Store.write. 8.6.43 returned the prepared
 * title / body / evidence, so Store.write's own preparation — the authoritative one that records `secret-redacted` in
 * the entry flags and `redactions` in the audit line — saw already-redacted text and recorded nothing. Under the
 * default "redact" policy a split/synthesize child containing a credential was stored redacted but with flags [] and
 * audit redactions 0, so callers like loci_get no longer said a credential had been stripped. Return the raw trimmed
 * values; Store.write prepares once (same policy, same function) and records the redaction itself.
 */
function validateChild(store, parent, child) {
  const rawTitle = typeof child?.title === 'string' ? child.title.trim() : '';
  const rawBody = typeof child?.body === 'string' ? child.body.trim() : '';
  if (!rawTitle || !rawBody) throw new Error('each new boundary needs a non-empty title and body');
  const constraint = requireConstraint(child.constraint ?? child.when);
  const strength = requireStrength(child.strength, parent.strength ?? 'hard');
  const exceptions = child.exceptions === undefined ? [] : normalizeExceptions(child.exceptions);
  const evidence = child.evidence ?? evidenceQuote(parent);
  const prepared = prepareForStorage({ title: rawTitle, body: rawBody, evidence }, { secretPolicy: store.live('secretPolicy') });
  if (prepared.rejected) {
    throw new MemoryRejectedError(`memory contains a high-confidence secret (${prepared.redactions.join(', ')}) and secretPolicy is "reject"`);
  }
  if (prepared.title.length === 0) throw new MemoryRejectedError('memory title must not be empty');
  if (prepared.body.length === 0) throw new MemoryRejectedError('memory body must not be empty');
  return { title: rawTitle, body: rawBody, constraint, strength, exceptions, evidence };
}

function writeChild(store, parent, spec, lineage, reason) {
  const result = store.write({
    class: 'boundary',
    scope: parent.scope,
    scopeKey: parent.scopeKey,
    scopeLabel: parent.scopeLabel,
    title: spec.title,
    body: spec.body,
    whenCondition: spec.constraint,
    strength: spec.strength,
    exceptions: spec.exceptions,
    evidence: spec.evidence,
    trustSource: 'tool',
    status: 'active',
    sourceSession: parent.sourceSession ?? null,
    sourceSessionTitle: parent.sourceSessionTitle ?? null,
    hitSessions: Array.isArray(parent.hitSessions) ? parent.hitSessions : [],
    lineage,
  });
  return result.entry;
}

/**
 * Apply one boundary operation. All content is caller-supplied; this returns `{op, ...}` with created/updated/archived ids.
 * @param store - a writable Store.
 * @param op - one of BOUNDARY_OPERATIONS.
 * @param input - operation-specific payload; `reason` is required for every operation.
 */
export function applyBoundaryOperation(store, op, input = {}) {
  if (!BOUNDARY_OPERATIONS.includes(op)) throw new Error(`unknown boundary operation: ${op}`);
  const reason = requireReason(input.reason);

  // v0.2 (2026-12-20): every operation is one SQLite transaction now. Inner Store.write/update/archive/merge calls
  // nest through savepoints, so a failure in a later step rolls back earlier steps of the same operation.
  return withTransaction(store.db, () => {
  if (op === 'relax' || op === 'tighten') {
    const entry = getBoundary(store, input.id);
    const currentStrength = entry.strength ?? 'hard';
    const currentExceptions = Array.isArray(entry.exceptions) ? entry.exceptions : [];
    let strength = requireStrength(input.strength, currentStrength);
    let exceptions = input.exceptions !== undefined ? normalizeExceptions(input.exceptions) : currentExceptions;
    if (op === 'relax') {
      if (STRENGTH_RANK[strength] > STRENGTH_RANK[currentStrength]) throw new Error('relax cannot raise strength; use tighten');
      if (input.addExceptions !== undefined) exceptions = normalizeExceptions([...exceptions, ...normalizeExceptions(input.addExceptions)]);
    } else {
      if (STRENGTH_RANK[strength] < STRENGTH_RANK[currentStrength]) throw new Error('tighten cannot lower strength; use relax');
      if (input.removeExceptions !== undefined) {
        const remove = new Set(normalizeExceptions(input.removeExceptions));
        exceptions = exceptions.filter((item) => !remove.has(item));
      }
    }
    const constraint = input.constraint === undefined ? entry.whenCondition : requireConstraint(input.constraint);
    const title = input.title === undefined ? entry.title : stringField(input.title, 'title');
    const body = input.body === undefined ? entry.body : stringField(input.body, 'body');
    if (!title || !body) throw new Error('boundary title and body must not be empty');
    const changed =
      strength !== currentStrength ||
      JSON.stringify(exceptions) !== JSON.stringify(currentExceptions) ||
      constraint !== entry.whenCondition ||
      title !== entry.title ||
      body !== entry.body;
    if (!changed) throw new Error(`${op} made no change to ${entry.id}`);
    const updated = store.update(entry.id, {
      ...revisionPatch(entry, { title, body, constraint, strength, exceptions }, { derivedFromBoundary: entry.id }, `${op}: ${reason}`),
      expectedRevision: entry.revision,
    });
    return { op, id: entry.id, entry: updated.entry ?? updated, archived: [] };
  }

  if (op === 'retire') {
    const entry = getBoundary(store, input.id);
    const archived = store.archive(entry.id, true, { actor: 'tool', reason: `retire: ${reason}` });
    return { op, id: entry.id, entry: archived, archived: [entry.id] };
  }

  if (op === 'merge') {
    const target = getBoundary(store, input.targetId);
    const sourceIds = Array.isArray(input.sourceIds) ? [...new Set(input.sourceIds)] : [];
    if (sourceIds.length === 0) throw new Error('merge requires sourceIds');
    for (const id of sourceIds) getBoundary(store, id);
    // v0.3 (2026-12-20, round 23): validate the optional patch the same way relax/tighten/resolve do. Before this,
    // a non-array `exceptions` (e.g. a bare string) was silently ignored by Store.merge while the sources were
    // still superseded, and an invalid strength surfaced only as a SQLite CHECK error. Reject the whole operation
    // up front, inside the transaction, before anything is written.
    const strength = input.strength === undefined ? undefined : requireStrength(input.strength, target.strength ?? 'hard');
    const exceptions = input.exceptions === undefined ? undefined : normalizeExceptions(input.exceptions);
    const title = input.title === undefined ? undefined : stringField(input.title, 'title');
    const body = input.body === undefined ? undefined : stringField(input.body, 'body');
    if (title !== undefined && !title) throw new Error('title must not be empty');
    if (body !== undefined && !body) throw new Error('body must not be empty');
    const result = store.merge({
      targetId: target.id,
      sourceIds,
      reason: `merge: ${reason}`,
      title,
      body,
      strength,
      exceptions,
    });
    return { op, id: target.id, entry: result.entry, archived: result.merged ?? sourceIds };
  }

  if (op === 'synthesize') {
    const sourceIds = Array.isArray(input.sourceIds) ? [...new Set(input.sourceIds)] : [];
    if (sourceIds.length < 2) throw new Error('synthesize requires at least two sourceIds');
    const sources = sourceIds.map((id) => getBoundary(store, id));
    const spec = validateChild(store, sources[0], input.boundary ?? input);
    const created = writeChild(store, sources[0], spec, { operation: 'synthesize', synthesizedFrom: sourceIds }, `synthesize: ${reason}`);
    for (const source of sources) store.archive(source.id, true, { actor: 'tool', reason: `synthesized into ${created.id}: ${reason}` });
    return { op, id: created.id, entry: created, archived: sourceIds };
  }

  if (op === 'split') {
    const parent = getBoundary(store, input.id);
    const children = Array.isArray(input.children) ? input.children : [];
    if (children.length < 2) throw new Error('split requires at least two children');
    // 8.6.42 / 8.6.43: validate every child first — including Store.write's own preparation (F3); a refused later
    // child must not write (or audit) the earlier ones.
    const specs = children.map((child) => validateChild(store, parent, child));
    const created = specs.map((spec) =>
      writeChild(store, parent, spec, { operation: 'split', splitFrom: parent.id }, `split from ${parent.id}: ${reason}`),
    );
    store.archive(parent.id, true, { actor: 'tool', reason: `split into ${created.map((c) => c.id).join(', ')}: ${reason}` });
    return { op, id: parent.id, created: created.map((entry) => entry.id), entries: created, archived: [parent.id] };
  }

  if (op === 'resolve') {
    const winner = getBoundary(store, input.winnerId);
    const loserIds = Array.isArray(input.loserIds) ? [...new Set(input.loserIds)] : [];
    if (loserIds.length === 0) throw new Error('resolve requires loserIds');
    for (const id of loserIds) {
      if (id === winner.id) throw new Error('winner cannot also be a loser');
      getBoundary(store, id);
    }
    let entry = winner;
    const patchKeys = ['title', 'body', 'constraint', 'strength', 'exceptions'];
    if (patchKeys.some((key) => input[key] !== undefined)) {
      const patch = {};
      for (const key of patchKeys) if (input[key] !== undefined) patch[key] = input[key];
      if (patch.constraint !== undefined) patch.constraint = requireConstraint(patch.constraint);
      if (patch.strength !== undefined) patch.strength = requireStrength(patch.strength, winner.strength);
      if (patch.exceptions !== undefined) patch.exceptions = normalizeExceptions(patch.exceptions);
      if (patch.title !== undefined) {
        patch.title = stringField(patch.title, 'title');
        if (!patch.title) throw new Error('title must not be empty');
      }
      if (patch.body !== undefined) {
        patch.body = stringField(patch.body, 'body');
        if (!patch.body) throw new Error('body must not be empty');
      }
      const updated = store.update(winner.id, {
        ...revisionPatch(winner, patch, { resolvedConflictWith: loserIds }, `resolve: ${reason}`),
        expectedRevision: winner.revision,
      });
      entry = updated.entry ?? updated;
    }
    for (const id of loserIds) store.archive(id, true, { actor: 'tool', reason: `resolved in favour of ${winner.id}: ${reason}` });
    return { op, id: winner.id, entry, archived: loserIds };
  }

  throw new Error(`unhandled boundary operation: ${op}`);
  });
}

/** Pure view of one boundary row for inspection/tests; does not write. */
export function boundaryView(entry) {
  return {
    id: entry.id,
    revision: entry.revision ?? null,
    title: entry.title ?? '',
    constraint: entry.whenCondition ?? null,
    strength: entry.strength ?? 'hard',
    exceptions: Array.isArray(entry.exceptions) ? entry.exceptions : [],
    lineage: entry.lineage && typeof entry.lineage === 'object' ? entry.lineage : {},
    archived: entry.archivedAt !== undefined && entry.archivedAt !== null,
    // 8.6.209 (round 262): expose the stored flags so an operation result tells its caller when the new revision was
    // withheld (instruction-like / index-echo) or redacted (secret-redacted). Without this the API/CLI envelope and
    // the CLI human output showed a boundary that had just been quarantined as if it were ordinary; a returned copy
    // keeps callers from mutating the stored flags array.
    flags: Array.isArray(entry.flags) ? entry.flags.filter((flag) => typeof flag === 'string' && flag.length > 0) : [],
  };
}

/**
 * Public, caller-facing envelope of one boundary-algebra result (8.6.31) — the single shape both the CLI `--json`
 * output and `POST /api/loci/boundary-op` return.
 *
 * `archived` lists only entries that really received an `archivedAt` (retire, split/synthesize sources, resolve
 * losers). `merge` absorbs its sources as superseded (`status: 'superseded'`, `archivedAt` still null; `restore`
 * refuses them with `is not archived`), so merge reports them under `superseded` with an empty `archived` list.
 * `synthesize`, like `split`, reports its new boundary id under `created`. `entry` / `entries` are boundaryView
 * shapes. The raw result returned by `applyBoundaryOperation` keeps its legacy `archived` list for internal callers.
 */
export function boundaryOperationEnvelope(result) {
  const views = Array.isArray(result.entries)
    ? result.entries.map(boundaryView)
    : result.entry
      ? [boundaryView(result.entry)]
      : [];
  const superseded = result.op === 'merge' ? [...(result.merged ?? result.archived ?? [])] : [];
  const archived = result.op === 'merge' ? [] : [...(result.archived ?? [])];
  const created = result.created ? [...result.created] : result.op === 'synthesize' && result.id ? [result.id] : undefined;
  return {
    op: result.op,
    id: result.id ?? null,
    archived,
    ...(superseded.length > 0 ? { superseded } : {}),
    ...(created ? { created } : {}),
    ...(Array.isArray(result.entries) ? { entries: views } : result.entry ? { entry: views[0] } : {}),
  };
}

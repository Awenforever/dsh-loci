/**
 * The memory store: one SQLite database, immutable revision rows, and the
 * lifecycle operations every surface (tools, panel, MCP, CLI) shares.
 *
 * Invariants this class owns:
 * - a fact is a chain of `(id, revision)` rows; an edit closes the old row and
 *   opens a new one, so history is never rewritten;
 * - `memory_head` always points at the newest row of each chain;
 * - `index_rev` changes only when the injected index could change, so a
 *   read-only turn never invalidates the prompt prefix;
 * - an injection gate of `status = 'active'` is enforced here, not by
 *   callers, so no surface can inject an unverified fact by accident.
 * @module dsh-loci/store
 */
import { createHash } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { AuditLog } from './audit.js';
import { wholeOption } from './options.js';
import { backupTo, closeDatabase, integrityCheck, openDatabase, quickCheck, tableCounts, withTransaction } from './db.js';
import { newEntityId, newMemoryId } from './ids.js';
import { migrate } from './migrate.js';
import { EmbeddingChannel, vectorToBlob } from './embedding.js';
import { MU_TURN_WEIGHT, MU_USE_WEIGHT, deriveBandEdges, muAdvance, muBand, muNow, muTrail } from './mu.js';
import { BUDGET_DEFAULTS, budgetFor } from '../budget.js';
import { bigramJaccard } from './tokenize.js';
import { AXIS_DEFAULTS, anchorAfterRecall, anchorForCreation, axisRegion, positionOf } from './axis.js';
import { META_KEYS, SCHEMA_VERSION, databaseVersion, readMeta, writeMeta } from './schema.js';
import { normalizeText, tokenStream, tokenize, buildQueryPlan } from './tokenize.js';
import { cleanText, KNOWN_PLACEHOLDER, normalizeTitle, prepareForStorage } from '../inject/sanitize.js';
import { assertInside } from '../paths.js';
import { upsertChain } from '../provenance.js';
import { assertSingleLineExceptions } from './boundary-exceptions.js';

/**
 * Relations a caller may declare between two facts.
 *
 * `supersedes` is written by the store itself (a revision replaces its predecessor).
 * The other two exist because real corrections are partial: `conflicts` says "these
 * disagree and a person must decide", `extends` says "this adds to that and both
 * hold". Neither changes what is injected — an entry still needs its own verification.
 */
export const RELATIONS = Object.freeze(new Set());

/** Ids that were revoked or never existed. */
export class MemoryNotFoundError extends Error {
  code = 'MEMORY_NOT_FOUND';
  constructor(id) {
    super(`memory not found: ${id}`);
    this.name = 'MemoryNotFoundError';
  }
}

/** Optimistic concurrency: the caller edited a revision that is no longer the head. */
export class RevisionConflictError extends Error {
  code = 'REVISION_CONFLICT';
  constructor(id, expected, actual) {
    super(`memory ${id} is at revision ${actual}, not ${expected}; re-read it and retry`);
    this.name = 'RevisionConflictError';
    this.expected = expected;
    this.actual = actual;
  }
}

/** A caller input the store refuses to persist. */
export class MemoryRejectedError extends Error {
  code = 'MEMORY_REJECTED';
  constructor(message) {
    super(message);
    this.name = 'MemoryRejectedError';
  }
}

/**
 * Exceptions as they are stored (8.6.43, reviewer-r85 F4): always a JSON array of strings. Non-arrays become [] (the
 * coercion write()/writeMany() always applied); every item goes through String(item) BEFORE the single-line predicate
 * runs, so the check sees exactly the text that is serialised — an object whose toJSON() emits a line break cannot
 * smuggle one past a String()-based check. The boundary algebra's normalizeExceptions still trims/dedupes/rejects
 * non-arrays for its own callers; this is the storage rule for direct Store callers.
 */
function storedExceptions(value) {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

/** Fields an entry exposes to callers, without the internal `ord`. */
function mapRow(row) {
  if (row === undefined) return undefined;
  return {
    id: row.id,
    revision: Number(row.revision),
    class: row.class,
    scope: row.scope,
    scopeKey: row.scope_key,
    scopeLabel: row.scope_label,
    title: row.title,
    body: row.body,
    tags: JSON.parse(row.tags ?? '[]'),
    entities: JSON.parse(row.entities ?? '[]'),
    status: row.status,
    trustSource: row.trust_source,
    flags: JSON.parse(row.flags ?? '[]'),
    validFrom: Number(row.valid_from),
    validTo: row.valid_to === null || row.valid_to === undefined ? null : Number(row.valid_to),
    recordedAt: Number(row.recorded_at),
    supersedes: row.supersedes ?? null,
    supersededBy: row.superseded_by ?? null,
    evidence: JSON.parse(row.evidence ?? '{}'),
    /** The episode shape, when this entry is one. Null for ordinary facts. */
    attempt: row.attempt ?? null,
    next: row.next_step ?? null,
    outcome: row.outcome ?? null,
    whenCondition: row.when_condition ?? null,
    // ---------------------------------------------------------------- v12
    /** What this entry changes: what I know, what I may not do, or what I can do. */
    class: row.class ?? 'episode',
    /** The μ at which this entry was written, and at which it was last looked at. */
    muBorn: row.mu_born ?? null,
    muProcessed: row.mu_processed ?? null,
    /** Procedure shape: the goal, the observable outcome, the ordered steps, the way to re-verify. */
    goal: row.goal ?? null,
    outcomeKey: row.outcome_key ?? null,
    steps: parseJsonArray(row.steps),
    verifyCmd: row.verify_cmd ?? null,
    /** Boundary shape: how hard the constraint is, and where it explicitly does not apply. */
    strength: row.strength ?? 'hard',
    exceptions: parseJsonArray(row.exceptions),
    /** Where this revision came from and why it exists. */
    lineage: parseJsonObject(row.lineage),
    /** Old titles and keywords this revision inherited, so a rewrite does not cost discoverability. */
    aliases: parseJsonArray(row.aliases),
    revisionReason: row.revision_reason ?? null,
    // ---------------------------------------------------------------- v13
    /** Which conversation this memory was born in, and what that conversation was called at the time. */
    sourceSessionTitle: row.source_session_title ?? null,
    /** The set of sessions that have used this entry; the raw `inject_count` double-counts, this does not. */
    hitSessions: parseJsonArray(row.hit_sessions),
    /** Citation back to the code or document the fact came from. */
    sourceRef: JSON.parse(row.evidence ?? '{}').ref ?? null,
    sourceSession: row.source_session ?? null,
    // v15/v16 lifecycle. `archivedAt` is "I know this exists and I am deliberately not using it" — reversible intent,
    // distinct from `deletedAt`, which is removal. It has to travel on the entry, or the flag is only a column.
    archivedAt: row.archived_at === null || row.archived_at === undefined ? null : Number(row.archived_at),
    name: row.name ?? null,
    // v14: the place in the provenance tree this memory came from. `path` is the whole chain, root first, and it is
    // what a reader uses to decide whether the memory applies here without reading it.
    nodeId: row.node_id ?? null,
    path: row.path ?? null,
    sourceEvent: row.source_event === null || row.source_event === undefined ? null : Number(row.source_event),
    verifiedAt: row.verified_at === null || row.verified_at === undefined ? null : Number(row.verified_at),
    verifiedBy: row.verified_by ?? null,
    pinned: Number(row.pinned) === 1,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    deletedAt: row.deleted_at === null || row.deleted_at === undefined ? null : Number(row.deleted_at),
  };
}

/**
 * Read the hit-session set, tolerating a shape an earlier version wrote.
 *
 * The intended element is `{id, workspace, mu}`. The first release of migration 12→13 wrote bare session-id strings
 * instead, and a store migrated by it carries that shape right now. Reading only the object form would make those
 * seeds invisible and then erase them on the next recorded hit, so a string is promoted to an object with an unknown
 * workspace rather than dropped.
 *
 * @param value - the raw `hit_sessions` column.
 * @returns objects with `id`, and `workspace`/`mu` possibly null.
 */
function parseHits(value) {
  const out = [];
  for (const hit of parseJsonArray(value)) {
    if (typeof hit === 'string' && hit !== '') {
      out.push({ id: hit, workspace: null, mu: null });
      continue;
    }
    if (hit === null || typeof hit !== 'object') continue;
    if (typeof hit.id !== 'string' || hit.id === '') continue;
    out.push(hit);
  }
  return out;
}

/**
 * Read a JSON array column without trusting it.
 *
 * These columns hold whatever a previous version or a hand-edit left behind. A revision that throws because an
 * unreadable alias column was written by an older release would make the entry impossible to correct — the repair
 * would need the repair. A malformed value reads as empty, which loses a hint and never loses the entry.
 */
function parseJsonArray(value) {
  if (Array.isArray(value)) return value;
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed = JSON.parse(value);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

/** Read a JSON object column without trusting it; same reasoning as `parseJsonArray`. */
function parseJsonObject(value) {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || value === '') return {};
  try {
    const parsed = JSON.parse(value);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * Combine inherited aliases with new ones, dropping blanks and repeats.
 *
 * Aliases exist so a rewrite does not cost the store its discoverability: the words a reader remembers are the
 * words of the version they read. Keeping the list short matters too — every alias is a way for an entry to match
 * a query it is not actually about.
 */
function mergeAliases(existing, incoming) {
  const seen = new Set();
  const out = [];
  for (const value of [...(existing ?? []), ...(incoming ?? [])]) {
    if (typeof value !== 'string') continue;
    const alias = value.trim();
    if (alias === '' || seen.has(alias)) continue;
    seen.add(alias);
    out.push(alias);
    if (out.length >= 32) break;
  }
  return out;
}

/** Trust and strength are both ordered scales; a merge takes the weakest member of each. */
const TRUST_RANK = { candidate: 0, disputed: 1, verified: 2 };
const STRENGTH_RANK = { advisory: 0, soft: 1, hard: 2 };
const weakest = (rank, values, fallback) =>
  values.reduce((worst, value) => (rank[value] < rank[worst] ? value : worst), fallback);

/**
 * How much of the previous entry still holds, declared by whoever performs the revision.
 *
 * Inheritance is a claim of continuity, and continuity is not automatic. If a memory now says 45 minutes where it
 * said 30, then the index entry for "30 minutes" points at something that says the opposite: keeping the alias
 * would preserve discoverability and destroy correctness at the same time. The tool cannot tell a clarification
 * from a reversal — that is a judgement about meaning — so the caller has to say which one it is.
 *
 * - `wording`   same claim, better words. Everything carries forward.
 * - `claim`     the fact changed. Discoverability aids and support belong to the old claim, not the new one.
 * - `reversal`  the previous claim was wrong. Same as `claim`, and the old entry is linked as contradicted.
 */
const CHANGE_KINDS = new Set(['wording', 'claim', 'reversal']);
const SUBSTANTIVE_CHANGES = new Set(['claim', 'reversal']);
// 8.6.227 (round 280): a memory id is printed verbatim in every output line (`id@revision · ...`) and used as the
// address in APIs, CLI and export file names. A caller-supplied id must be a plain identifier and never carry a
// credential-shaped or instruction-like string; an unsafe id is refused rather than stored or echoed.
const MEMORY_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
function assertSafeMemoryId(id, unsafe) {
  if (typeof id !== 'string' || !MEMORY_ID_PATTERN.test(id) || unsafe === true) {
    throw new MemoryRejectedError(
      'id must be a plain identifier (1-128 letters, digits, "_", ".", "-") without credential-shaped or instruction-like text',
    );
  }
}

/** Normalise a caller's `change` field; an unstated change is treated as the harmless kind. */
const changeKind = (value) => (CHANGE_KINDS.has(value) ? value : 'wording');

/**
 * Work out what a merged entry inherits from several parents at once.
 *
 * A merge is not a revision of one entry: it has N parents, and each field has to be decided against all of them.
 * The choices below are not arbitrary — each one is the answer to "what would be lost or overstated otherwise".
 *
 * @param rows - the target first, then each source. Raw `memory` rows.
 * @param options - `operation` and `reason` for the lineage record.
 * @returns the aggregated fields, or a `refusal` explaining why the merge should not happen.
 */
function compositeInheritance(rows, options = {}) {
  const own = (row, key, fallback) => {
    try {
      const parsed = JSON.parse(row[key] ?? fallback);
      return parsed ?? JSON.parse(fallback);
    } catch {
      return JSON.parse(fallback);
    }
  };

  // --- procedures: an alternative is not a duplicate ------------------------------------------------
  //
  // Two procedures that reach the same outcome by different steps are 殊途同归 — they are a fallback for each
  // other. Merging them would delete one of the two ways of getting the job done and call it tidying up. The same
  // test catches the opposite error: procedures aiming at different goals share no claim worth merging.
  const classes = new Set(rows.map((row) => row.class ?? 'episode'));
  if (classes.has('procedure')) {
    if (classes.size > 1) {
      return { refusal: 'a procedure cannot be merged with an entry of another class' };
    }
    const goals = new Set(rows.map((row) => row.goal ?? ''));
    if (goals.size > 1) {
      return { refusal: `these procedures serve different goals (${[...goals].join(' / ')}), so they are not the same memory` };
    }
    const outcomes = new Set(rows.map((row) => row.outcome_key ?? ''));
    if (outcomes.size > 1) {
      return { refusal: `these procedures reach different outcomes (${[...outcomes].join(' / ')}), so merging them would assert an equivalence that does not hold` };
    }
    const stepSets = new Set(
      rows.map((row) => JSON.stringify(own(row, 'steps', '[]')).toLowerCase().replace(/\s+/g, '')),
    );
    if (stepSets.size > 1) {
      return {
        refusal:
          'these procedures reach the same outcome by different steps, so they are alternatives rather than duplicates; keep both and let recall offer the second when the first fails',
      };
    }
  }

  // --- scope: widening needs a decision, not a default ----------------------------------------------
  const scopeKeys = new Set(rows.map((row) => row.scope_key));
  if (scopeKeys.size > 1) {
    return { refusal: 'the entries span different scopes; pass an explicit target scope so widening it is a choice' };
  }

  return {
    // Every parent's wording stays searchable. This is the whole reason aliases exist, and a merge multiplies the
    // need: after it, N sets of words no longer appear in the text.
    aliases: mergeAliases(
      rows.flatMap((row) => [...parseJsonArray(row.aliases), row.title_norm ?? '']),
      rows.map((row) => row.title_norm),
    ),
    // The merged claim borrows support from every parent, so every parent's evidence is kept. Nesting it under
    // `derivedFrom` keeps the original shapes readable instead of flattening unrelated keys into one object.
    evidence: {
      derivedFrom: rows.map((row) => ({
        id: row.id,
        revision: Number(row.revision),
        class: row.class,
        evidence: parseJsonObject(row.evidence),
      })),
      note: 'merged; each parent evidence is preserved under derivedFrom',
    },
    // Merging does not make the knowledge younger: the oldest constituent sets the age, because the experience
    // behind it happened when it happened.
    muBorn: rows.reduce(
      (earliest, row) => {
        const born = row.mu_born === null || row.mu_born === undefined ? null : Number(row.mu_born);
        if (born === null) return earliest;
        return earliest === null ? born : Math.min(earliest, born);
      },
      null,
    ),
    // **The weakest trust wins.** A merged entry asserts everything its parents asserted, so it can only be as
    // trustworthy as the least trustworthy thing folded into it — treating it otherwise would launder a candidate
    // into a verified fact by merging it with one.
    status: weakest(TRUST_RANK, rows.map((row) => row.status), 'active'),
    // Same reasoning for a boundary's strength: synthesising two constraints must not silently produce a harder
    // one than the caller asked for.
    strength: weakest(STRENGTH_RANK, rows.map((row) => row.strength ?? 'hard'), 'hard'),
    // Every carve-out any parent had still applies to the combined statement.
    exceptions: [...new Set(rows.flatMap((row) => parseJsonArray(row.exceptions)))],
    // Machine flags are observations about the text, and a merged entry contains all of it: if any parent was
    // flagged for an index echo or a redacted secret, the combined entry carries that material too.
    flags: [...new Set(rows.flatMap((row) => parseJsonArray(row.flags)))],
    // Every session that needed any parent needed the knowledge that is now in one place. Unlike the counters — where
    // a maximum is right because near-duplicates are returned together for one question — this is a set, so a union
    // counts each occasion once and loses nothing.
    hitSessions: (() => {
      const seen = new Set();
      const out = [];
      for (const row of rows) {
        for (const hit of parseHits(row.hit_sessions)) {
          if (seen.has(hit.id)) continue;
          seen.add(hit.id);
          out.push(hit);
        }
      }
      return out.length > 64 ? out.slice(out.length - 64) : out;
    })(),
    lineage: {
      derivesFrom: rows.map((row) => `memory:${row.id}@${Number(row.revision)}`),
      operation: options.operation ?? 'merge',
      reason: options.reason ?? null,
      // Per-parent contributions are recorded so the aggregation above is auditable rather than mysterious: a
      // reader can see that the merged entry kept 7 injections because one parent had 7, not because two had 4.
      contributions: rows.map((row) => ({
        id: row.id,
        revision: Number(row.revision),
        class: row.class,
        muBorn: row.mu_born === null || row.mu_born === undefined ? null : Number(row.mu_born),
        status: row.status,
      })),
    },
  };
}

/** Statuses that may be injected or returned by default. */
export const INJECTABLE_STATUSES = Object.freeze(['active']);

/**
 * The kinds a person can review. Everything else — episodic summaries, working notes — is
 * either history or scratch, and Review hides it. One list, used by the counter and the UI,
 * so the number and the list cannot drift apart again.
 */
// The classes the panel can list. Every class the store writes is one of these.
export const REVIEWABLE_KINDS = Object.freeze(['episode', 'boundary', 'procedure']);

/** Flags the quarantine gate reads, and the only ones a human release removes (8.6.16). */
export const QUARANTINE_FLAGS = Object.freeze(['instruction-like', 'index-echo']);

/**
 * 8.6.50 (round 92): flags stored on a row are the sanitizer's findings PLUS whatever the caller knows.
 * Caller metadata (an importer's `imported`, a merge's inherited flags) used to REPLACE `prepared.flags`, so a row
 * whose body was redacted or read like an instruction could be stored without `secret-redacted`/`instruction-like`
 * and slip past the quarantine gate. Sanitizer flags come first; caller flags are appended and duplicates removed.
 *
 * @param preparedFlags - flags detected by prepareForStorage.
 * @param callerFlags - optional flags supplied by the caller.
 * @returns the flags to store.
 */
function flagsForStorage(preparedFlags, callerFlags) {
  if (!Array.isArray(callerFlags)) return preparedFlags;
  return [...new Set([...preparedFlags, ...callerFlags])];
}

/** The phrase a caller must echo before the whole store is forgotten. */
export const CONFIRM_ALL = 'forget everything';

/**
 * Open (and, when needed, create or migrate) the database behind one plugin
 * activation.
 */
export class Store {
  /**
   * @param options - `memoryRoot`, `paths`, `config`, `log`, `pluginVersion`,
   *   `now`, `quoteVerifier`.
   */
  constructor(options) {
    this.memoryRoot = options.memoryRoot;
    this.paths = options.paths;
    this.config = options.config ?? {};
    this.live = options.live ?? ((key) => this.config[key]);
    this.log = options.log;
    this.now = options.now ?? (() => Date.now());
    this.quoteVerifier = options.quoteVerifier ?? (() => false);
    this.pluginVersion = options.pluginVersion ?? '0.0.0';
    /** Recorded host version, so support can see which point release met this store. */
    this.hostVersion = options.hostVersion ?? undefined;
    this.readOnly = options.readOnly === true;
    this.db = openDatabase({ file: this.paths.db, readOnly: this.readOnly });
    this.audit = this.readOnly
      ? { append() {}, flush() {}, tail() { return []; }, close() {} }
      : new AuditLog({
          file: this.paths.audit,
          maxBytes: this.config.auditMaxBytes,
          keep: this.config.auditKeep,
          log: this.log,
        });
    this.migration = this.readOnly
      ? { from: databaseVersion(this.db), to: SCHEMA_VERSION, steps: [], backup: undefined }
      : migrate(this.db, {
          backupDir: this.paths.backups,
          pluginVersion: this.pluginVersion,
          log: this.log,
          now: this.now(),
        });
    this.vector = { mode: this.config.vectorMode ?? 'off', healthy: false, lastError: null, lastCheckedAt: null };
    this.embedding = new EmbeddingChannel({
      mode: this.config.vectorMode,
      endpoint: this.config.vectorEndpoint,
      model: this.config.vectorModel,
      timeoutMs: this.config.vectorTimeoutMs,
      minScore: this.config.vectorMinScore,
      log: this.log,
    });
    this.quoteChecked = 0;
  }

  /** Refuse a mutation on a read-only (MCP facade) handle. */
  #assertWritable() {
    if (this.readOnly === true) throw new MemoryRejectedError('this handle is read-only');
  }
  /** Close the database and flush the audit buffer. */
  close() {
    this.audit?.close();
    closeDatabase(this.db);
    this.db = undefined;
  }

  /** Current schema version of the open database. */
  schemaVersion() {
    return databaseVersion(this.db);
  }

  /** Monotonic index revision; changes only when the injected set may change. */
  indexRev() {
    return Number(readMeta(this.db, META_KEYS.indexRev) ?? '0');
  }

  /** Bump the index revision inside the caller's transaction. */
  bumpIndexRev() {
    writeMeta(this.db, META_KEYS.indexRev, String(this.indexRev() + 1));
  }

  /**
   * The earliest instant after `now` at which the live set of some stored row in `scopeKeys` can change by itself —
   * the next `valid_from` or `valid_to` that lies ahead, or null when no row has one.
   *
   * 8.6.257 (round 312): the event-time interval is part of every "currently valid" predicate (indexEntries, ruleEntries,
   * countIndex, countAttention, search, stats, ...), but crossing a boundary is not a write: `index_rev` does not move
   * and no row changes. A reader that caches a rendered view keyed by `index_rev` therefore has to key on time as well.
   * The prompt-section cache used the UTC day, which only caught expiries at midnight: an entry with `valid_to` at
   * 11:00 stayed in the injected section until the next day (and an entry with `valid_from` at 11:00 stayed absent).
   * This value changes exactly when the temporal predicates can flip, so the cache entry is invalidated at the right
   * instant without rebuilding on every turn.
   *
   * @param scopeKeys - explicit scope keys (an empty or non-array value has no boundary).
   * @param now - reference instant (the Store clock by default).
   * @returns the next boundary timestamp, or null.
   */
  nextTemporalBoundary(scopeKeys, now = this.now()) {
    if (!Array.isArray(scopeKeys) || scopeKeys.length === 0) return null;
    const marks = scopeKeys.map(() => '?').join(', ');
    const row = this.db
      .prepare(
        `SELECT MIN(boundary) AS next FROM (
           SELECT m.valid_from AS boundary FROM memory m WHERE m.scope_key IN (${marks}) AND m.valid_from > ?
           UNION ALL
           SELECT m.valid_to AS boundary FROM memory m WHERE m.scope_key IN (${marks}) AND m.valid_to IS NOT NULL AND m.valid_to > ?
         )`,
      )
      .get(...scopeKeys, now, ...scopeKeys, now);
    const next = row?.next;
    return next === null || next === undefined ? null : Number(next);
  }

  /**
   * Persist one memory, applying the trust gate, dedupe, and revision rules.
   *
   * @param input - see {@link writeShape}.
   * @returns `{entry, created, updated, deduplicated, possibleDuplicates, warnings}`.
   */
  write(input) {
    this.#assertWritable();
    const now = this.now();
    const prepared = prepareForStorage(input, { secretPolicy: this.live('secretPolicy') });
    if (prepared.rejected) {
      throw new MemoryRejectedError(
        `memory contains a high-confidence secret (${prepared.redactions.join(', ')}) and secretPolicy is "reject"`,
      );
    }
    if (prepared.scopeKeyUnsafe === true) {
      throw new MemoryRejectedError('scopeKey must not contain a high-confidence secret or instruction-like text');
    }
    // 8.6.227 (round 280): validate a caller-supplied id before any dedupe early-return or transaction work.
    if (input.id !== undefined) assertSafeMemoryId(input.id, prepared.idUnsafe === true);
    if (prepared.title.length === 0) throw new MemoryRejectedError('memory title must not be empty');
    if (prepared.body.length === 0) throw new MemoryRejectedError('memory body must not be empty');

    const scope = input.scope ?? 'workspace';
    // 8.6.226 (round 279): unsafe scopeKeys are refused above; a clean key is stored byte-for-byte as prepared.
    const scopeKey = prepared.scopeKey ?? input.scopeKey;
    if (typeof scopeKey !== 'string' || scopeKey.length === 0) {
      throw new MemoryRejectedError('scopeKey is required');
    }
    // 8.6.226 (round 279): prepared identity metadata (named-pattern secret scan; instruction-like flagged).
    const trustSource = prepared.trustSource ?? input.trustSource ?? 'tool';
    const evidence = prepared.evidence ?? {};
    const status = this.#resolveStatus();

    const contentHash = createHash('sha256')
      .update(`${normalizeTitle(prepared.title)}\n${normalizeText(prepared.body)}`, 'utf8')
      .digest('hex');
    const titleNorm = normalizeTitle(prepared.title);

    // 8.6.43 (reviewer-r85 F5): validate the caller's list before the dedupe shortcut below can return an existing
    // row. With the check only in #insertRevision, an identical same-scope write carrying ["bad\nline"] came back as
    // deduplicated:true instead of being refused (nothing was written, but the caller never learned the list is invalid).
    assertSingleLineExceptions(
      input.class === 'boundary' || input.class === 'procedure' ? input.class : 'episode',
      storedExceptions(input.exceptions),
    );

    const existing = this.#findByHash(scopeKey, contentHash);
    if (existing !== undefined && input.force !== true) {
      return {
        entry: this.get(existing.id).entry,
        created: false,
        updated: false,
        deduplicated: true,
        possibleDuplicates: [],
        warnings: [],
      };
    }

    const sameTitle = this.#findByTitle(scopeKey, titleNorm);
    // A same-title write is *reported*, never silently applied: a model that
    // reuses a title must not overwrite text the user already confirmed. The
    // caller has to address the entry by id (`op:'update'`) once it has seen it.
    if ((input.op ?? 'create') === 'create' && sameTitle !== undefined && input.allowUpdateByTitle === true) {
      return this.update(sameTitle.id, {
        ...input,
        expectedRevision: sameTitle.revision,
        status,
      });
    }

    const warnings = [];
    const possibleDuplicates = [];
    if (sameTitle !== undefined) {
      possibleDuplicates.push({
        id: sameTitle.id,
        revision: Number(sameTitle.revision),
        title: prepared.title,
        similarity: 1,
        reason: 'same-title',
      });
      warnings.push(
        `an entry with this title already exists (${sameTitle.id}); writing it again creates a second entry - use id + op:update to revise it`,
      );
    }
    if (input.force !== true) {
      const similar = this.#findSimilar(scopeKey, prepared, contentHash);
      possibleDuplicates.push(...similar);
      if (similar.length > 0) {
        warnings.push(
          `similar memory already exists (${similar.map((hit) => hit.id).join(', ')}); pass force:true to keep both`,
        );
        if (input.requireUnique === true) {
          return { entry: null, created: false, updated: false, deduplicated: false, possibleDuplicates, warnings };
        }
      }
    }

    const id = input.id ?? newMemoryId(now);
    const ord = withTransaction(this.db, () => {
      const inserted = this.#insertRevision({
        id,
        revision: 1,
        scope,
        scopeKey,
        // 8.6.222 (round 275): the sanitizer-prepared metadata (labels / lineage) is what is stored; without a
        // secret hit the prepared value is the raw input (newline-preserving labels stay raw for the render folding).
        scopeLabel: prepared.scopeLabel ?? '',
        title: prepared.title,
        titleNorm,
        body: prepared.body,
        tags: prepared.tags,
        entities: prepared.entities,
        status,
        trustSource,
        flags: flagsForStorage(prepared.flags, input.flags),
        validFrom: Number.isFinite(input.validFrom) ? input.validFrom : now,
        validTo: Number.isFinite(input.validTo) ? input.validTo : null,
        supersedes: null,
        evidence,
        sourceSession: prepared.sourceSession ?? null,
        sourceEvent: Number.isSafeInteger(input.sourceEvent) ? input.sourceEvent : null,
        pinned: input.pinned === true ? 1 : 0,
        // Anything other than an explicit 'always' is 'topic'. See `docs/MEMORY-CONTRACT.md` §1: the
        // conservative default is the point, because "we did not ask" is not evidence of standing.
        contentHash,
        createdAt: now,
        now,
        verifiedBy: status === 'active' ? (prepared.verifiedBy ?? input.verifiedBy ?? trustSource) : null,
        verifiedAt: status === 'active' ? now : null,
        // 8.6.221 (round 274): store the class-specific fields the sanitizer prepared (secret-scanned, redacted under
        // the policy and instruction-scanned), not the raw caller values. Lesson ceilings match the old #lessonFields
        // cleaning (empty -> null); procedure / exception values are capped by LIMITS in prepareForStorage.
        attempt: prepared.attempt ?? null,
        next: prepared.next ?? null,
        outcome: prepared.outcome ?? null,
        whenCondition: prepared.whenCondition ?? null,
        // ---------------------------------------------------------------- v12
        //
        // A new entry fills only the fields its class uses. Everything else stays null rather than picking up a
        // default that would look like a stated fact: an empty `steps` on a boundary, or a `goal` on an episode,
        // would each read as "the caller said so" when it means "this class has no such field".
        class: input.class === 'boundary' || input.class === 'procedure' ? input.class : 'episode',
        goal: prepared.goal ?? null,
        outcomeKey: prepared.outcomeKey ?? null,
        steps: Array.isArray(input.steps) ? prepared.steps : null,
        verifyCmd: prepared.verifyCmd ?? null,
        strength: input.strength === 'soft' || input.strength === 'advisory' ? input.strength : 'hard',
        exceptions: Array.isArray(prepared.exceptions) ? prepared.exceptions : [],
        // A brand new entry has no revision history, so its lineage is empty. It is filled by `update()`.
        lineage: prepared.lineage ?? {},
        // 8.6.219 (round 272): store what the sanitizer prepared (secret-scanned, instruction-scanned), not the raw
        // caller list. prepareForStorage always returns an array; the fallback only covers a synthetic prepared value.
        aliases: Array.isArray(prepared.aliases) ? prepared.aliases : [],
        revisionReason: null,
        // v13: the conversation this came from is the entry's directory, and its title is the densest available
        // summary of the context that produced it.
        sourceSessionTitle: prepared.sourceSessionTitle ?? null,
        // 8.6.223 (round 276): prepared hitSessions (secret-scanned; technical ids are hygiene only, not instruction text).
        hitSessions: Array.isArray(prepared.hitSessions) ? prepared.hitSessions : [],
      });
      // The relation graph is gone: relations that are recorded live on the entry as `lineage` and `supersedes`.
      // v14: where this memory comes from. The path is written by a second statement rather than added to
      // `#insertRevision`'s fifty-column VALUES list, because that list's placeholder count is the single most
      // fragile thing in this file — it has already drifted once and produced a silent column shift. Two statements
      // inside the same transaction are cheap; a miscounted placeholder is not.
      if (typeof input.path === 'string' && input.path !== '') {
        // 8.6.224 (round 277): the prepared chain, path and nodeId all describe the same tree position.
        this.#attachProvenance(id, 1, prepared.provenance ?? input.provenance, prepared.nodeId ?? null, prepared.path ?? input.path, now);
      }
      // A new memory is growth, and growth is one of the two things that move the clock. It also
      // stamps the entry's own birth so its distance can be computed later without guessing.
      // **A write advances the clock by how novel it was, not by one.**
      //
      // Remembering something already known does not move the agent's understanding, so it must not age every
      // other memory. `#noveltyOf` compares against what is already stored; a near-duplicate scores close to 1
      // and contributes almost nothing.
      const accretion = this.#noveltyOf(input.title, input.body, id);
      const mu = this.#advanceMu({ add: 1, accretion, reason: 'write', now });
      // **A new entry lands at the entrance, not at the habitat.** 8.6.244 (round 299): stamp both clock
      // readings and the entrance anchor through the shared helper (the old `muProducedNow` flag passed above was
      // never read by #insertRevision, so mu_processed stayed NULL and every new write counted as unanchored).
      this.#stampBirthMu(id, mu);
      this.bumpIndexRev();
      return inserted;
    });

    this.audit.append(
      'write',
      {
        id,
        rev: 1,
        op: 'create',
        scope,
        scopeKey,
        status,
        bytes: Buffer.byteLength(prepared.title) + Buffer.byteLength(prepared.body),
        redactions: prepared.redactions.length,
        flags: prepared.flags,
        // Whether the caller supplied these, not just what they ended up as.
        //
        // `applies` defaults to 'topic', which is right for the data but makes the
        // column unreadable as evidence: a deliberate topical verdict and a write that never mentioned the
        // field produce identical rows. After 5.2.0 shipped, three curator writes came back all-topic and
        // there was no way to tell whether the new prompt was working or being ignored — the first
        // question anyone would ask of a field that exists to be filled in.
        supplied: {
          whenCondition: input.whenCondition !== undefined,
        },
      },
      { sync: true },
    );
    return {
      entry: this.get(id, { ord }).entry,
      created: true,
      updated: false,
      deduplicated: false,
      possibleDuplicates,
      warnings,
    };
  }

  /**
   * Write a new revision of an existing memory.
   * @param id - memory id.
   * @param input - the same shape as {@link Store.write} plus `expectedRevision`.
   */
  update(id, input) {
    this.#assertWritable();
    const now = this.now();
    const head = this.#headRow(id);
    // 8.6.238 (round 293): #headRow now exposes the memory_head lifecycle. Only an active head (archived or not) may
    // be revised; a soft-deleted entry (previously resurrected here because head.status was always undefined) and a
    // merged-away superseded chain are closed history.
    if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
    if (Number.isSafeInteger(input.expectedRevision) && input.expectedRevision !== Number(head.row.revision)) {
      throw new RevisionConflictError(id, input.expectedRevision, Number(head.row.revision));
    }
    // **An edit that does not mention a field means "leave it", not "erase it".**
    //
    // `prepareForStorage` fills every absent field with an empty value, which is right for a new entry and catastrophic
    // for a revision: `loci_revise --action compress` sends only a body, so the title became `""`, the evidence quote
    // became `""`, tags became `[]`, and the birth session became null — one rewrite erased the entry's identity, its
    // support and its provenance. Measured before this fix:
    //
    //   before {"title":"原来的标题","quote":"用户原话证据","sourceSession":"session-born","tags":["tagA"]}
    //   after  {"title":"","quote":"","sourceSession":null,"tags":[]}
    //
    // So the stored row is merged in first and the caller's fields override it. A field can still be emptied, but only
    // by saying so explicitly.
    const inheritedTitle = typeof input.title === 'string' ? input.title : String(head.row.title ?? '');
    const inheritedTags = Array.isArray(input.tags) ? input.tags : parseJsonArray(head.row.tags);
    const inheritedEntities = Array.isArray(input.entities) ? input.entities : parseJsonArray(head.row.entities);
    const declaredChange = changeKind(input.change);
    const substantive = SUBSTANTIVE_CHANGES.has(declaredChange);
    // 8.6.255 (round 310): an explicit `muBorn` is how merge() pins the consolidated entry's oldest-parent birth
    // reading (see `compositeInheritance`). Such a revision is not a fresh claim born now: the merge owns the clock
    // (ln2 once per superseded source) and the target keeps its inherited anchor. Treating the declared change as a
    // new claim here too made merge({change:'claim'|'reversal'}) advance an extra ln2 for the target's own old
    // revision and reset the entrance anchor to that intermediate reading, while muBorn stayed the oldest parent's —
    // age and position then disagreed, and sinceRecall reported sources.length*ln2 with no recall. `change` stays the
    // recorded lineage label either way. (Before this, only wording/default merges had the documented r300 semantics.)
    const newClaim = substantive && input.muBorn === undefined;
    // 8.6.48 (round 90): an edit that does not mention body/evidence leaves them alone. Before this only title/tags/
    // entities were inherited into `effective`, so prepareForStorage saw an absent body and wrote body: "" — a
    // title-only update erased the entry's text. A claim/reversal does not inherit the old support.
    const inheritedBody = typeof input.body === 'string' ? input.body : String(head.row.body ?? '');
    const inheritedEvidence = input.evidence !== undefined ? input.evidence : (substantive ? {} : parseJsonObject(head.row.evidence));
    // 8.6.219 (round 272): aliases join the prepared field set. Merge first (incoming or inherited, plus the old-title
    // alias) so the list that is actually stored is the list the sanitizer scans for secrets and instruction-like text.
    // The order and caps are unchanged from mergeAliases (32 aliases, trimmed, deduplicated).
    const mergedAliases = substantive
      ? mergeAliases([], Array.isArray(input.aliases) ? input.aliases : [])
      : mergeAliases(
          Array.isArray(input.aliases) ? input.aliases : parseJsonArray(head.row.aliases),
          [head.row.title_norm, input.previousAlias],
        );
    // 8.6.221 (round 274): the class-specific fields join the prepared field set too. Compute the final values first
    // (incoming when supplied, else the head row — preserving the existing nullish / explicit-clear semantics), so the
    // stored list is exactly the list the sanitizer scans for secrets and instruction-like text.
    const inheritedWhen = input.whenCondition !== undefined ? input.whenCondition : (head.row.when_condition ?? null);
    const inheritedAttempt = input.attempt !== undefined ? input.attempt : (head.row.attempt ?? null);
    const inheritedOutcome = input.outcome !== undefined ? input.outcome : (head.row.outcome ?? null);
    const inheritedNext = input.next !== undefined ? input.next : (head.row.next_step ?? null);
    const inheritedGoal = input.goal ?? head.row.goal ?? null;
    const inheritedOutcomeKey = input.outcomeKey ?? head.row.outcome_key ?? null;
    const inheritedSteps = input.steps ?? parseJsonArray(head.row.steps);
    const inheritedVerifyCmd = input.verifyCmd ?? head.row.verify_cmd ?? null;
    const inheritedExceptions = input.exceptions === undefined ? parseJsonArray(head.row.exceptions) : storedExceptions(input.exceptions);
    // 8.6.222 (round 275): metadata joins the prepared field set too. Build the final lineage (inherited + incoming +
    // change / reason / derivesFrom) before preparing so the sanitizer scans exactly the lineage that is stored.
    const finalLineage = {
      ...parseJsonObject(head.row.lineage),
      ...(input.lineage ?? {}),
      change: declaredChange,
      reason: typeof input.revisionReason === 'string' ? input.revisionReason : (input.lineage?.reason ?? null),
      derivesFrom: input.lineage?.derivesFrom ?? `memory:${id}@${Number(head.row.revision)}`,
    };
    // 8.6.224 (round 277): the tree position joins the prepared metadata (incoming when supplied, else the head row).
    const inheritedNodeId = input.nodeId ?? head.row.node_id ?? null;
    const inheritedPath = input.path ?? head.row.path ?? null;
    const effective = {
      ...input,
      title: inheritedTitle,
      body: inheritedBody,
      evidence: inheritedEvidence,
      tags: inheritedTags,
      entities: inheritedEntities,
      aliases: mergedAliases,
      whenCondition: inheritedWhen,
      attempt: inheritedAttempt,
      outcome: inheritedOutcome,
      next: inheritedNext,
      goal: inheritedGoal,
      outcomeKey: inheritedOutcomeKey,
      steps: inheritedSteps,
      verifyCmd: inheritedVerifyCmd,
      exceptions: inheritedExceptions,
      scopeLabel: input.scopeLabel ?? head.row.scope_label,
      sourceSession: input.sourceSession ?? head.row.source_session ?? null,
      sourceSessionTitle: input.sourceSessionTitle ?? head.row.source_session_title ?? null,
      // 8.6.226 (round 279): identity metadata joins the prepared field set (incoming or inherited / current default).
      trustSource: input.trustSource ?? head.row.trust_source,
      verifiedBy: input.verifiedBy ?? 'tool',
      scopeKey: input.scopeKey ?? head.row.scope_key,
      lineage: finalLineage,
      // 8.6.223 (round 276): hitSessions join the prepared field set (incoming or inherited).
      hitSessions: Array.isArray(input.hitSessions) ? input.hitSessions : parseJsonArray(head.row.hit_sessions),
      // 8.6.224 (round 277): path / nodeId are rendered in from: lines and returned by JSON surfaces.
      nodeId: inheritedNodeId,
      path: inheritedPath,
    };
    // 8.6.219 (round 272): always prepare here (the write() same-title path used to hand over an override prepared
    // without the merged aliases, which would have skipped the scan of the inherited old-title alias).
    const prepared = prepareForStorage(effective, { secretPolicy: this.live('secretPolicy') });
    if (prepared.rejected) {
      throw new MemoryRejectedError(`memory contains a high-confidence secret (${prepared.redactions.join(', ')})`);
    }
    if (prepared.scopeKeyUnsafe === true) {
      throw new MemoryRejectedError('scopeKey must not contain a high-confidence secret or instruction-like text');
    }
    // The row's evidence is the prepared one (redacted quote, policy-checked). A substantive edit that does not restate
    // evidence still stores {} — the old support belonged to the old words.
    const preparedEvidence = prepared.evidence ?? {};
    // 8.6.56 (round 98, reviewer-r94 FIX-5): whitespace-only strings and empty arrays carry no evidence; they must
    // normalize to {} like an empty quote. Non-blank strings, non-empty arrays, numbers (including 0) and booleans
    // count as real content.
    const hasPreparedEvidence = Object.entries(preparedEvidence).some(([key, value]) => {
      if (key === 'quote') return typeof value === 'string' && value.length > 0;
      if (key === 'redacted') return Array.isArray(value) && value.length > 0;
      if (typeof value === 'string') return value.trim().length > 0;
      if (Array.isArray(value)) return value.length > 0;
      return value !== undefined && value !== null;
    });
    // 8.6.54 (round 96, reviewer-r93 N5): an empty support is stored as {} whether it was omitted on a substantive
    // edit, explicitly passed as {} / null, or reduced to an empty quote. R90-2 normalized only the omitted case, so
    // explicit {} / null stored {quote:""}; the shape now follows the content, not the caller's spelling.
    const evidence = substantive && input.evidence === undefined ? {} : (hasPreparedEvidence ? preparedEvidence : {});
    // 8.6.53 (round 95, reviewer-r93 N2): a revision inherits the row's non-quarantine metadata flags (imported /
    // curated / ungrounded …) whether or not the caller repeats them; `secret-redacted` is carried only while the
    // prepared content still carries a redaction (evidence.redacted or a [REDACTED:…] placeholder). Quarantine flags
    // are NEVER inherited: each revision is judged on its own text (a released entry stays released on a clean edit;
    // an instruction-like new body is re-flagged by prepared.flags above).
    const priorFlags = parseJsonArray(head.row.flags);
    const inheritedMetadata = priorFlags.filter((flag) => {
      if (typeof flag !== 'string' || flag.length === 0) return false;
      if (QUARANTINE_FLAGS.includes(flag)) return false;
      if (flag === 'secret-redacted') {
        const evidenceRedacted = Array.isArray(evidence.redacted) && evidence.redacted.length > 0;
        // 8.6.56 (round 98, reviewer-r94 FIX-2): tags and entity names are redacted too (sanitize.js scans them), so
        // a [REDACTED:…] placeholder there is still a live redaction in the revision and keeps the secret-redacted
        // label on a title-only edit.
        const placeholderTexts = [
          prepared.title,
          prepared.body,
          typeof evidence.quote === 'string' ? evidence.quote : '',
          typeof evidence.ref === 'string' ? evidence.ref : '',
          ...(Array.isArray(prepared.tags) ? prepared.tags : []),
          ...(Array.isArray(prepared.aliases) ? prepared.aliases : []),
          ...(Array.isArray(prepared.entities) ? prepared.entities.flatMap((entity) => [entity?.name, entity?.kind]) : []),
          // 8.6.221 (round 274): class-specific fields are rendered too, so their placeholders keep the label alive.
          prepared.whenCondition ?? '',
          prepared.attempt ?? '',
          prepared.outcome ?? '',
          prepared.next ?? '',
          prepared.goal ?? '',
          prepared.outcomeKey ?? '',
          prepared.verifyCmd ?? '',
          ...(Array.isArray(prepared.steps) ? prepared.steps : []),
          ...(Array.isArray(prepared.exceptions) ? prepared.exceptions : []),
          // 8.6.222 (round 275): metadata is rendered too (header / evidence suffix / lineage line).
          prepared.scopeLabel ?? '',
          prepared.sourceSession ?? '',
          prepared.sourceSessionTitle ?? '',
          JSON.stringify(prepared.lineage ?? {}),
          // 8.6.223 (round 276): structured evidence / hit sets are returned by JSON surfaces too.
          JSON.stringify(prepared.evidence ?? {}),
          JSON.stringify(prepared.hitSessions ?? []),
          JSON.stringify(prepared.provenance ?? []),
          // 8.6.224 (round 277): path / nodeId placeholders keep the secret-redacted label alive on title-only edits.
          typeof prepared.path === 'string' ? prepared.path : '',
          typeof prepared.nodeId === 'string' ? prepared.nodeId : '',
          // 8.6.226 (round 279): identity metadata placeholders keep the secret-redacted label alive on title-only edits.
          typeof prepared.trustSource === 'string' ? prepared.trustSource : '',
          typeof prepared.verifiedBy === 'string' ? prepared.verifiedBy : '',
          typeof prepared.scopeKey === 'string' ? prepared.scopeKey : '',
        ];
        // 8.6.59 (round 102, reviewer-r97 NOTE-1): only complete placeholders scanSecrets can actually emit count;
        // a user-forged [REDACTED:fake] must not keep the secret-redacted label alive on a title-only update.
        const placeholder = KNOWN_PLACEHOLDER.test(
          placeholderTexts.map((value) => (typeof value === 'string' ? value : '')).join('\n'),
        );
        return evidenceRedacted || placeholder;
      }
      return true;
    });
    const carriedFlags = [...inheritedMetadata, ...(Array.isArray(input.flags) ? input.flags : [])];
    const revision = Number(head.row.revision) + 1;
    const contentHash = createHash('sha256')
      .update(`${normalizeTitle(prepared.title)}\n${normalizeText(prepared.body)}`, 'utf8')
      .digest('hex');
    // v19 made `status` a lifecycle, not a trust grade: an edit supersedes the previous revision and the new one is active. There is no
    // "candidate" to park and no human to wait for. (Until 2026-11-25 this spot carried a three-branch ternary whose every branch returned
    // 'active', plus a `#textWasVerified` check whose result could not change the outcome — the trust model had already been deleted, the
    // code just still described it.)
    const status = input.status ?? 'active';
    // 8.6.242 (round 297): an edit preserved wording, tags, archived_at and provenance but reset the event-time
    // interval every time: an omitted validFrom became now and an omitted validTo became null. A future-valid entry
    // lost its end and an expired entry became live again after the smallest edit (merge targets too, because merge
    // calls update). The interval belongs to the claim, not to the revision text; inherit it from the head unless the
    // caller supplies validFrom / validTo. A finite number overrides it, `validTo: null` explicitly clears it to
    // open-ended, and a supplied non-finite value keeps the old fallback for that field.
    const inheritedValidFrom = Number.isFinite(head.row.valid_from) ? Number(head.row.valid_from) : now;
    const inheritedValidTo = Number.isFinite(head.row.valid_to) ? Number(head.row.valid_to) : null;

    const ord = withTransaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE memory SET valid_to = ?, status = 'superseded', superseded_by = ?, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(now, `${id}@${revision}`, now, id, Number(head.row.revision));
      // 8.6.245 (round 300): a substantive revision supersedes the old claim, so the documented supersede term
      // (ln2 per superseded claim) advances μ; a wording edit is the same knowledge restated and moves nothing.
      // The new claim is born at that post-advance reading (age/drift start at zero). 8.6.255 (round 310): a revision
      // with an explicit muBorn (merge's oldest-parent rule) is not a new claim; its clock semantics belong to merge().
      const claimMu = newClaim
        ? this.#advanceMu({ superseded: 1, reason: 'supersede', now })
        : this.muNow();
      const inserted = this.#insertRevision({
        id,
        revision,
        scope: input.scope ?? head.row.scope,
        scopeKey: prepared.scopeKey ?? input.scopeKey ?? head.row.scope_key,
        scopeLabel: prepared.scopeLabel ?? head.row.scope_label ?? '',
        title: prepared.title,
        titleNorm: normalizeTitle(prepared.title),
        body: prepared.body,
        tags: prepared.tags,
        entities: prepared.entities,
        status,
        trustSource: prepared.trustSource ?? input.trustSource ?? head.row.trust_source,
        flags: flagsForStorage(prepared.flags, carriedFlags),
        validFrom: input.validFrom === undefined ? inheritedValidFrom : Number.isFinite(input.validFrom) ? input.validFrom : now,
        validTo: input.validTo === undefined ? inheritedValidTo : Number.isFinite(input.validTo) ? input.validTo : null,
        supersedes: `${id}@${Number(head.row.revision)}`,
        // Provenance is inherited unconditionally: a revision is the same memory in a new form, so the conversation it
        // was born in does not change because somebody edited the wording in a different session.
        sourceSession: prepared.sourceSession ?? null,
        sourceEvent: Number.isSafeInteger(input.sourceEvent)
          ? input.sourceEvent
          : (head.row.source_event ?? null),
        pinned: input.pinned === true ? 1 : Number(head.row.pinned),
        contentHash,
        // A revision that does not restate the lesson keeps the previous shape: fixing a
        // typo in the title must not silently erase why the lesson exists. 8.6.51 (round 93): "not restated" means
        // the caller did not mention the field. prepareForStorage cleans a supplied empty string to null (8.6.221),
        // and the old nullish fallback then restored the head value, so an explicit '' or null could never clear the
        // field. Now a supplied field's prepared value wins (non-empty sets it, '' / null clears it); omitted inherits.
        // 8.6.221 (round 274): these are the PREPARED lesson values from effective above (inherited when omitted,
        // scanned when supplied), never the raw caller values.
        attempt: prepared.attempt ?? null,
        next: prepared.next ?? null,
        outcome: prepared.outcome ?? null,
        whenCondition: prepared.whenCondition ?? null,
        createdAt: Number(head.row.created_at),
        now,
        verifiedBy: status === 'active' ? (prepared.verifiedBy ?? input.verifiedBy ?? 'tool') : null,
        verifiedAt: status === 'active' ? now : null,
        // ---------------------------------------------------------------- v12
        //
        // **A revision is the same memory in a new form — but only as far as it still is.** Everything that made
        // the entry discoverable and trusted comes with it when the claim survived the edit, and stays behind when
        // it did not. See `CHANGE_KINDS`: the caller declares which, because telling a clarification from a
        // reversal is a judgement about meaning and this layer does not make those.
        class: input.class ?? head.row.class ?? 'episode',
        goal: prepared.goal ?? null,
        outcomeKey: prepared.outcomeKey ?? null,
        steps: prepared.steps ?? null,
        verifyCmd: prepared.verifyCmd ?? null,
        strength: input.strength ?? head.row.strength ?? 'hard',
        // 8.6.221 (round 274): stored from the prepared inheritance computed above (items coerced + scanned).
        exceptions: Array.isArray(prepared.exceptions) ? prepared.exceptions : [],
        // The birth reading belongs to the knowledge, not to the wording — for a wording change. When the claim
        // itself changed, the new claim is new knowledge and its age starts now: an updated fact is current, not
        // ancient, and carrying the old birth reading would make the store believe a fresh correction is stale.
        //
        // A merge supplies its own: the combined entry is as old as its oldest parent, so it takes an explicit value
        // rather than either default.
        muBorn: Number.isFinite(input.muBorn) ? Number(input.muBorn) : newClaim ? claimMu : (head.row.mu_born ?? null),
        muProcessed: claimMu,
        // Lineage answers "where did this come from, and why did it change". Each hop is recorded rather than
        // replacing the previous one, so a compressed entry still knows it descends from a longer original.
        //
        // `derivesFrom` is a string for an ordinary revision and an **array** for a merge: a merged entry has as
        // many parents as it had sources, and naming only one of them would make the others unattributable.
        // 8.6.222 (round 275): stored from the prepared lineage computed above (finalLineage was prepared).
        lineage: prepared.lineage ?? finalLineage,
        // Old titles stay searchable — **for a wording change only.**
        //
        // After a reversal, "回滚窗口 30 分钟" would match an entry that says 45 minutes. That is not
        // discoverability, it is a wrong answer with a helpful shape. Callers that decide a particular old term is
        // still a fair way to find the new claim can name it: `aliases` is then taken as given.
        // 8.6.219 (round 272): these are the PREPARED aliases computed from mergedAliases above — the raw list is
        // never stored without the secret scan / instruction-like scan.
        aliases: Array.isArray(prepared.aliases) ? prepared.aliases : mergedAliases,
        // Evidence is the support for a claim. When the claim changed, the old support supports the old words; it
        // has to be restated, and inheriting it would hang someone else's proof on a new statement. 8.6.48 (round 90):
        // write the PREPARED evidence computed above — this line used to override it with the caller's raw object, so
        // a supplied evidence quote containing a secret was stored unredacted while the row was flagged
        // secret-redacted and the audit line counted the redaction.
        evidence,
        // 8.6.224 (round 277): store the PREPARED reason (the same text lineage.reason holds), not the raw caller text.
        revisionReason: typeof input.revisionReason === 'string' ? (prepared.lineage?.reason ?? null) : null,
        // v13: inherited unconditionally. Provenance and usage are history; a changed claim does not change where
        // the memory came from or which conversations have already needed it.
        sourceSessionTitle: prepared.sourceSessionTitle ?? null,
        hitSessions: Array.isArray(prepared.hitSessions) ? prepared.hitSessions : parseJsonArray(head.row.hit_sessions),
      });
      // 8.6.245 (round 300): a new claim is born at the entrance with the post-supersede reading as its anchor
      // (usage counters and last-used instants survive the reset; before this the age restarted but the position
      // stayed at the old claim's spot). Wording edits keep the inherited anchor.
      if (newClaim) this.#anchorEntrance(id, claimMu);
      // The tree position travels with the revision. It is not in `#insertRevision`'s column list, and without this the edited memory
      // silently moved from its session to its workspace — the tree claimed the provenance changed when only the wording did.
      // 8.6.224 (round 277): store the prepared tree position computed from the inherited/supplied effective values.
      const storedNodeId = prepared.nodeId ?? null;
      const storedPath = prepared.path ?? null;
      if (storedNodeId !== null || storedPath !== null) {
        this.db
          .prepare('UPDATE memory SET node_id = ?, path = ? WHERE id = ? AND revision = ?')
          .run(storedNodeId, storedPath, id, revision);
      }
      // 8.6.199 (round 252): archived_at is likewise absent from `#insertRevision`'s column list. Without carrying it, an
      // edit of an archived entry inserted a new active head with archived_at NULL and silently pulled the entry back
      // into recall (observed on 8.6.198: archivedAt null after update; search returned it again). The new revision of
      // an archived entry starts archived at the same instant; restore/unarchive still clears it via archive(id, false).
      if (head.row.archived_at !== null && head.row.archived_at !== undefined) {
        this.db
          .prepare('UPDATE memory SET archived_at = ? WHERE id = ? AND revision = ?')
          .run(head.row.archived_at, id, revision);
      }
      // Supersession used to be recorded twice — in the `supersedes` column and as a `memory_edge` row. The
      // edge copy is gone with the rest of the graph; the column is the record, and every reader uses it.
      // A revision is not always a full replacement. "The rollback window is 45 minutes
      // now, but database changes still get 30" contradicts the old entry on one clause
      // and agrees on another; superseding it would destroy the part that is still true.
      // Callers can therefore declare a weaker relation and both facts stay readable.
      // Relations are recorded as lineage and supersedes, not as edges.
      this.bumpIndexRev();
      return inserted;
    });

    // The size before the edit, and where both sizes stood against the allowance. Without these, the audit can say "a rewrite
    // happened" but not "the budget asked for it" or "it made the memory smaller" — and the third calibration criterion needs both.
    const bytesBefore = Buffer.byteLength(String(head.row.title ?? '')) + Buffer.byteLength(String(head.row.body ?? ''));
    const bytesAfter = Buffer.byteLength(prepared.title) + Buffer.byteLength(prepared.body);
    const position = this.muPositions().entries.find((row) => row.id === id);
    const budgetParams = this.budgetParameters();
    const budgetAfter = budgetFor({ bytes: bytesAfter, p: position?.p, class: input.class ?? head.row.class }, budgetParams);
    const overBefore = budgetFor({ bytes: bytesBefore, p: position?.p, class: input.class ?? head.row.class }, budgetParams).over;

    this.audit.append(
      'write',
      {
        id,
        rev: revision,
        op: 'update',
        status,
        scopeKey: prepared.scopeKey ?? input.scopeKey ?? head.row.scope_key,
        bytes: bytesAfter,
        bytesBefore,
        mu: this.muNow(),
        overBefore,
        budget: { suggested: budgetAfter.suggested, hard: budgetAfter.hard, over: budgetAfter.over },
        redactions: prepared.redactions.length,
        flags: prepared.flags,
        supplied: {
          whenCondition: input.whenCondition !== undefined,
        },
      },
      { sync: true },
    );
    return {
      entry: this.get(id, { ord }).entry,
      created: false,
      updated: true,
      deduplicated: false,
      possibleDuplicates: [],
      warnings: [],
    };
  }

  /**
   * Record that an entry was looked at, without changing it.
   *
   * This is the write behind `revise --action keep`, and it is the operation that keeps a store from eating itself.
   * Without it, the only way to answer "is this still true?" would be to rewrite the entry, so every review would
   * either change something or leave the entry drifting toward the forgotten end. Reviewing is work; `touch` is how
   * the work is recorded.
   *
   * It writes no revision: nothing about the entry changed, and inventing one would make the history claim an edit
   * that never happened.
   *
   * @param id - memory id.
   * @returns the entry, with its fresh clock reading.
   */
  touch(id) {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
    const mu = this.muNow();
    this.db
      .prepare('UPDATE memory SET mu_processed = ? WHERE id = ? AND revision = ?')
      .run(mu, id, Number(head.row.revision));
    this.audit.append('touch', { id, mu }, { sync: true });
    return this.get(id).entry;
  }

  /**
   * Record a doubt about an entry without deciding anything.
   *
   * `revise --action contest` lands here. The reason it does not change the entry is the same reason the plugin does
   * not judge conflicts: deciding that two constraints really contradict each other, or that a constraint is too
   * strong, requires understanding what they mean. What the caller has is an *observation* — something happened that
   * the entry did not predict — and that observation is what gets stored, so a person can adjudicate with evidence
   * instead of a memory.
   *
   * @param id - memory id.
   * @param input - `kind` (the pathology), `evidence` (required), `note`.
   * @returns `{entry, contest}`.
   */
  contest(id, input = {}) {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
    const evidence = typeof input.evidence === 'string' ? input.evidence.trim() : '';
    if (evidence.length === 0) {
      throw new MemoryRejectedError('contest requires evidence: a doubt without an observation is a guess');
    }
    const contest = {
      kind: typeof input.kind === 'string' ? input.kind : null,
      evidence: evidence.slice(0, 4000),
      note: typeof input.note === 'string' ? input.note.slice(0, 1000) : null,
      at: this.now(),
      mu: this.muNow(),
      revision: Number(head.row.revision),
    };
    this.audit.append('contest', { id, ...contest }, { sync: true });
    return { entry: this.get(id).entry, contest };
  }

  /**
   * Record that repeated use confirmed an entry.
   *
   * Not a content change: it moves the birth reading forward a little and leaves the words alone. Strengthening is
   * what distinguishes "this has been right every time it was needed" from "this has not been checked", and without
   * it the axis treats both the same.
   *
   * @param id - memory id.
   * @param input - `reason` (required by the caller), `amount` in μ.
   * @returns the entry.
   */
  strengthen(id, input = {}) {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
    const amount = Number.isFinite(input.amount) ? Math.max(0, Number(input.amount)) : 10;
    const mu = this.muNow();
    // The birth reading is pulled toward the present, so an entry that keeps proving itself is treated as current
    // rather than ageing out on a calendar it earned the right to skip.
    const born = head.row.mu_born === null || head.row.mu_born === undefined ? null : Number(head.row.mu_born);
    const nextBorn = born === null ? null : Math.min(born + amount, mu);
    this.db
      .prepare('UPDATE memory SET mu_born = ?, mu_processed = ? WHERE id = ? AND revision = ?')
      .run(nextBorn, mu, id, Number(head.row.revision));
    this.audit.append(
      'strengthen',
      { id, from: born, to: nextBorn, reason: typeof input.reason === 'string' ? input.reason.slice(0, 400) : null },
      { sync: true },
    );
    return this.get(id).entry;
  }

  /**
   * Record that one session used this entry.
   *
   * This is what makes a session a directory rather than a label: the birth session says where a memory lives, and
   * the hit set says which other conversations have needed it. From that set a second fact becomes derivable —
   * see `hitWorkspaces` — and that is the evidence a `global` scope claim should rest on.
   *
   * A set, not a counter. `inject_count` already exists and overcounts, because near-duplicates are returned together
   * for one question; an entry that nine sessions needed would show eighteen injections and look twice as important
   * as it is.
   *
   * The workspace is stored with the id because it cannot be recovered later: the session may be gone, and the entry
   * needs to know whether the sessions that used it came from different projects.
   *
   * @param id - memory id.
   * @param input - `sessionId` (required), `workspace` key, `mu` reading.
   * @returns the entry, or null when the id is unknown (a hit on a deleted entry is not an error).
   */
  /**
   * Set or clear the archived flag.
   *
   * Archiving is a third state beside "deleted" and "active", and it exists because those two are not enough: a person
   * often knows perfectly well that a memory exists and is still true, and simply does not want it turning up any more.
   * Deleting it would be a lie about the world; keeping it active is what makes recall noisy. `archived_at` says exactly
   * that, and it is reversible without leaving a trace in the history, because nothing about the memory changed.
   *
   * Archived entries stay readable by id and listable in the panel; they stop appearing in recall, which is the surface
   * the flag is about.
   *
   * @param id - memory id.
   * @param archived - true to archive, false to bring it back.
   * @param options - `actor`, `reason`.
   * @returns the entry.
   */
  archive(id, archived = true, options = {}) {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined) throw new MemoryNotFoundError(id);
    // 8.6.238 (round 293): a superseded head is a merged-away closed chain, not a live entry. Setting or clearing
    // archived_at on it used to turn an archived merge source into a ghost listed by archivedEntries and let
    // archive(id, false) answer with a superseded entry as if it had been restored. Refuse both directions; the
    // archive state of a live entry is the only one this operation governs.
    if (head.status === 'superseded') {
      throw new MemoryRejectedError(`${id} is superseded (merged away); it cannot be archived or restored`);
    }
    // A forgotten (soft-deleted) entry is gone from every surface; giving it an archived_at would be a latent state that
    // resurfaces if the deletion is later restored. One guard in the store covers every door — CLI, HTTP API, boundary
    // algebra and any other caller (8.6.35).
    if (archived && head.row.status === 'deleted') {
      throw new Error(`${id} is deleted (forgotten); it cannot be archived`);
    }
    const now = this.now();
    withTransaction(this.db, () => {
      // Unarchiving ends an absence. Record [archived_at, now) before the column is cleared (schema v23): it is the
      // only witness that the entry was set aside during that interval, and as-of queries consult it.
      if (!archived) this.#recordAbsence(id, 'archived', head.row.archived_at, now);
      // Archiving an already-archived entry keeps the original start: overwriting it would shorten the recorded gap.
      const archivedAt = archived ? (head.row.archived_at ?? now) : null;
      this.db
        .prepare('UPDATE memory SET archived_at = ?, updated_at = ? WHERE id = ? AND revision = ?')
        .run(archivedAt, now, id, Number(head.row.revision));
      this.bumpIndexRev();
    });
    this.audit.append(
      archived ? 'archive' : 'unarchive',
      { id, actor: options.actor ?? 'tool', reason: options.reason ?? null },
      { sync: true },
    );
    return this.get(id).entry;
  }

  /**
   * The archived entries, newest first — what a person opens the panel to look at after "I know it exists".
   *
  * @param options - `limit`, `offset`, optional `scopeKeys` to restrict to the scopes a surface is allowed to read
   *   (the panel lists everything; `/loci review` names the scopes of the conversation it runs in). An explicit
   *   `scopeKeys` array that is empty — or contains no usable non-empty string — lists nothing; omitting `scopeKeys`
   *   keeps the admin whole-store view. (8.6.186: before this, an explicit empty list dropped the WHERE clause and
   *   leaked other scopes' archived entries, unlike `quarantinedEntries`/`stats`/`list`.)
  * @returns `{entries, total}`.
   */
  archivedEntries(options = {}) {
    const limit = wholeOption(options.limit, 100, 1, 500);
    const offset = wholeOption(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const hasScopeFilter = Array.isArray(options.scopeKeys);
    const scopeKeys = hasScopeFilter
      ? options.scopeKeys.filter((key) => typeof key === 'string' && key !== '')
      : [];
    if (hasScopeFilter && scopeKeys.length === 0) return { entries: [], total: 0 };
    // 8.6.199 (round 252): only the current head revision decides whether an entry is archived. Counting/selecting over
    // every revision (the old query had no memory_head join) counted a superseded archived revision once per edit and
    // could list an id whose live head was no longer archived. Joined to memory_head so one entry is one row.
    const scopeClause = scopeKeys.length > 0 ? ` AND m.scope_key IN (${scopeKeys.map(() => '?').join(', ')})` : '';
    // 8.6.238 (round 293): archivedEntries lists the entries a person set aside — a live head with archived_at set.
    // A superseded head (merged-away source) is closed history even if an older release left archived_at on it (and
    // merge now refuses archived participants outright); it must never appear here for a person to "restore".
    const total = Number(
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE m.archived_at IS NOT NULL AND m.deleted_at IS NULL AND h.status = 'active'${scopeClause}`)
        .get(...scopeKeys).n,
    );
    const ids = this.db
      .prepare(
        `SELECT m.id FROM memory m JOIN memory_head h ON h.ord = m.ord
          WHERE m.archived_at IS NOT NULL AND m.deleted_at IS NULL AND h.status = 'active'${scopeClause}
          ORDER BY m.archived_at DESC LIMIT ? OFFSET ?`,
      )
      .all(...scopeKeys, limit, offset)
      .map((row) => row.id);
    return { entries: ids.map((id) => this.get(id).entry), total };
  }

  /**
   * The current entries the quarantine gate keeps out of retrieval (instruction-like text, index echoes), newest first.
   *
   * The same predicate as countAttention(scopeKeys, {archived:false}) and search's gate, so "N withheld" and the list a
   * person reviews cannot disagree. Unlike archivedEntries this never widens to every scope on its own: without explicit
   * scopeKeys it returns nothing, because a list of quarantined text is exactly what must not leak across projects.
   *
   * @param options - `limit`, `offset`, `scopeKeys`.
   * @returns `{entries, total}`.
   */
  quarantinedEntries(options = {}) {
    const limit = wholeOption(options.limit, 100, 1, 500);
    const offset = wholeOption(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const scopeKeys = Array.isArray(options.scopeKeys)
      ? options.scopeKeys.filter((key) => typeof key === 'string' && key !== '')
      : [];
    if (scopeKeys.length === 0) return { entries: [], total: 0 };
    const now = options.now ?? this.now();
    const marks = scopeKeys.map(() => '?').join(', ');
    // 8.6.243 (round 298): "currently valid" is the whole event-time interval [valid_from, valid_to) — a row whose
    // valid_from is still in the future has not started yet (the same contract search(asOf) already uses).
    const where =
      `(COALESCE(flags, '[]') LIKE '%"instruction-like"%' OR COALESCE(flags, '[]') LIKE '%"index-echo"%')
       AND status = 'active' AND deleted_at IS NULL AND archived_at IS NULL AND (valid_to IS NULL OR valid_to > ?) AND valid_from <= ?
       AND scope_key IN (${marks})`;
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM memory WHERE ${where}`).get(now, now, ...scopeKeys).n);
    const ids = this.db
      .prepare(`SELECT id FROM memory WHERE ${where} ORDER BY updated_at DESC LIMIT ? OFFSET ?`)
      .all(now, now, ...scopeKeys, limit, offset)
      .map((row) => row.id);
    return { entries: ids.map((id) => this.get(id).entry), total };
  }

  /**
   * Release an entry from the quarantine gate — a person's decision, never the model's.
   *
   * `instruction-like` and `index-echo` are flags the sanitiser writes when text reads like an order to a model or
   * like an echo of the stored index. They keep the entry out of recall and injection. A gate is not a verdict: someone
   * who has read the entry and judges it benign must be able to lift it, or a false positive would be permanent. Only
   * those two flags are removed; everything else on the entry (for example `secret-redacted`, `imported`) stays. The
   * change is recorded in the audit log. An edit made later re-runs the sanitiser, so turning the text back into
   * instruction-shaped wording quarantines that new revision again — this releases this revision, not future ones.
   *
   * There is deliberately no `loci_*` tool for this: the model can neither quarantine itself out of the gate nor grant
   * itself a release. The human doors are the panel's Archive tab (`POST /api/loci/release-quarantine`) and this store
   * API. Releasing an entry that is not quarantined changes nothing and records nothing.
   *
   * @param id - memory id.
   * @param options - `actor`, `reason`.
   * @returns the entry.
   */
  releaseQuarantine(id, options = {}) {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined) throw new MemoryNotFoundError(id);
    // 8.6.240 (round 295): a merged-away superseded chain is closed history, like every other mutator since 8.6.238.
    // This was the last guard still reading head.row.status and it happily cleared the quarantine flags of a
    // superseded merge source (observed: flags ["instruction-like"] -> [] on a status 'superseded' entry).
    if (head.status === 'superseded') {
      throw new MemoryRejectedError(`${id} is superseded (merged away); it cannot be released from quarantine`);
    }
    // A soft-deleted entry is out of recall and out of the quarantine list; lifting its gate flags would be an action
    // nobody can observe as "released", so it is refused until the entry is restored.
    if (head.row.status === 'deleted') throw new MemoryRejectedError(`${id} is deleted; restore it before releasing it from quarantine`);
    const flags = parseJsonArray(head.row.flags);
    const removed = flags.filter((flag) => QUARANTINE_FLAGS.includes(flag));
    if (removed.length === 0) return this.get(id).entry;
    const remaining = flags.filter((flag) => !QUARANTINE_FLAGS.includes(flag));
    const now = this.now();
    // The reason is free text from a human surface; only a trimmed, bounded string is kept, anything else is recorded
    // as null rather than serialised verbatim into the audit line.
    const reason = typeof options.reason === 'string' && options.reason.trim().length > 0 ? options.reason.trim().slice(0, 400) : null;
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE memory SET flags = ?, updated_at = ? WHERE id = ? AND revision = ?')
        .run(JSON.stringify(remaining), now, id, Number(head.row.revision));
      this.bumpIndexRev();
    });
    try {
      // The audit line is part of the release: a human gate that cannot be recorded must not stay open. Strict mode makes
      // a failed disk write throw instead of warning, so the flag change below can be undone and the caller told no.
      this.audit.append(
        'release-quarantine',
        { id, rev: Number(head.row.revision), removed, actor: options.actor ?? 'panel', reason },
        { sync: true, strict: true },
      );
    } catch (error) {
      const previousUpdatedAt = head.row.updated_at === null || head.row.updated_at === undefined ? now : Number(head.row.updated_at);
      try {
        withTransaction(this.db, () => {
          this.db
            .prepare('UPDATE memory SET flags = ?, updated_at = ? WHERE id = ? AND revision = ?')
            .run(JSON.stringify(flags), previousUpdatedAt, id, Number(head.row.revision));
          this.bumpIndexRev();
        });
      } catch {
        /* keep the original audit failure */
      }
      throw new MemoryRejectedError(`audit write failed, so the release from quarantine was rolled back: ${String(error?.message ?? error)}`);
    }
    return this.get(id).entry;
  }

  recordHit(id, input = {}) {
    const sessionId = typeof input.sessionId === 'string' ? input.sessionId : undefined;
    if (sessionId === undefined || sessionId.length === 0) return null;
    const head = this.#headRow(id);
    if (head === undefined || head.status !== 'active') return null;

    const hits = parseHits(head.row.hit_sessions);
    const workspace = typeof input.workspace === 'string' ? input.workspace : null;
    const existing = hits.find((hit) => hit.id === sessionId);
    if (existing !== undefined) {
      // A session that comes back to the same memory is one occasion, not two. Only the last-seen reading moves.
      existing.mu = Number.isFinite(input.mu) ? Number(input.mu) : (existing.mu ?? null);
      existing.workspace = existing.workspace ?? workspace;
    } else {
      hits.push({ id: sessionId, workspace, mu: Number.isFinite(input.mu) ? Number(input.mu) : null });
    }
    // Bounded: the set is evidence, not an archive. Dropping the oldest readings keeps the derived workspace count
    // about current use rather than everything since the beginning.
    const bounded = hits.length > 64 ? hits.slice(hits.length - 64) : hits;
    // 8.6.228 (round 282): hit_sessions is a persisted metadata field sanitized on write/update/writeMany (round 276);
    // this direct telemetry mutator used to append sessionId/workspace raw. Prepare the bounded set through the
    // hitSessions slot: named-pattern secrets are redacted (or rejected under the reject policy), clean values stay
    // exact, legacy raw hits heal on the next hit, and a redaction marks the entry secret-redacted.
    const preparedHits = prepareForStorage(
      { title: 'hit record', body: 'hit record', hitSessions: bounded },
      { secretPolicy: this.live('secretPolicy') },
    );
    if (preparedHits.rejected) {
      throw new MemoryRejectedError(`hit record contains a high-confidence secret (${preparedHits.redactions.join(', ')})`);
    }
    const safeHits = Array.isArray(preparedHits.hitSessions) ? preparedHits.hitSessions : bounded;
    const hitRedactions = [...new Set(Array.isArray(preparedHits.redactions) ? preparedHits.redactions : [])];
    const currentFlags = parseJsonArray(head.row.flags);
    const nextFlags =
      hitRedactions.length > 0 && !currentFlags.includes('secret-redacted')
        ? [...currentFlags, 'secret-redacted']
        : currentFlags;
    if (hitRedactions.length > 0) {
      this.db
        .prepare('UPDATE memory SET hit_sessions = ?, flags = ? WHERE id = ? AND revision = ?')
        .run(JSON.stringify(safeHits), JSON.stringify(nextFlags), id, Number(head.row.revision));
    } else {
      this.db
        .prepare('UPDATE memory SET hit_sessions = ? WHERE id = ? AND revision = ?')
        .run(JSON.stringify(safeHits), id, Number(head.row.revision));
    }
    return this.get(id).entry;
  }

  /**
   * How many distinct workspaces have needed this entry.
   *
   * The number behind a `global` proposal: a memory that several different projects have independently needed is, by
   * observation, not project-specific. Deriving it is measurement — acting on it is a judgement, so this only ever
   * returns a count and a recommendation for someone else to accept.
   *
   * @param id - memory id.
   * @returns `{sessions, workspaces, projectScoped, recommendGlobal}`.
   */
  hitWorkspaces(id) {
    const head = this.#headRow(id);
    if (head === undefined) throw new MemoryNotFoundError(id);
    const hits = parseHits(head.row.hit_sessions);
    const sessions = new Set(hits.map((hit) => hit.id).filter((value) => typeof value === 'string'));
    const workspaces = new Set(hits.map((hit) => hit.workspace).filter((value) => typeof value === 'string'));
    // 8.6.258 (round 313): only a workspace-scoped entry's own scope_key names a workspace. The old check added
    // `ownWorkspace` whenever it was neither '' nor the literal string 'global' — but the other scope kinds carry their
    // own keys (`project:<hash>`, `session:<id>`, and `global:` *with* the colon, which never equals 'global'). A
    // project- or session-scoped entry used by one workspace therefore counted two "workspaces" (the hit's
    // `workspace:x` plus its own `project:y` / `session:z`) and recommendGlobal turned true after a single project's
    // use; a global-scoped entry counted 'global:' as an extra workspace. Count the entry's own key only when the
    // entry really lives in a workspace scope.
    const ownScope = String(head.row.scope ?? '');
    const ownWorkspace = String(head.row.scope_key ?? '');
    if (ownScope === 'workspace' && ownWorkspace.startsWith('workspace:')) workspaces.add(ownWorkspace);
    return {
      sessions: sessions.size,
      workspaces: workspaces.size,
      projectScoped: workspaces.size <= 1,
      // Two independent projects is the smallest number that supports "not specific to either".
      recommendGlobal: workspaces.size >= 2 && String(head.row.scope) !== 'global',
    };
  }

  /**
   * Record a proposal to promote a lesson into the governance file.
   *
   * The proposal is **stored** rather than returned, because a proposal that lives only in a tool result disappears
   * with the session that made it — and a lesson is worth promoting exactly when it has been needed across several
   * conversations, which is later than the moment it was first noticed.
   *
   * Nothing is written to `AGENTS.md`. That file loads on every turn, so a wrong rule there is wrong everywhere at
   * once, and the plugin is not the authority for it. This records the candidate text and the evidence; a person
   * decides.
   *
   * @param id - the memory being promoted.
   * @param input - `text` (the exact lines proposed), `why` (the evidence).
   * @returns `{proposal, span}`.
   */
  proposeGraduation(id, input = {}) {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
    const text = typeof input.text === 'string' ? input.text.trim() : '';
    const why = typeof input.why === 'string' ? input.why.trim() : '';
    if (text.length === 0) throw new MemoryRejectedError('a graduation proposal needs the text it proposes');
    if (why.length === 0) throw new MemoryRejectedError('a graduation proposal needs its evidence');

    // 8.6.228 (round 282): proposals are persisted in the entry's lineage and rendered (the graduate reply and the
    // boundary lineage line), yet this direct mutator used to write text/why raw past prepareForStorage. Prepare them
    // through the body / verifyCmd string slots (ceilings 8192 / 2000 cover the 4000 / 2000 proposal ceilings):
    // named-pattern secrets are redacted (or rejected under the reject policy), control characters are cleaned, and
    // instruction-like or index-echo proposal text is refused before anything is written.
    const preparedProposal = prepareForStorage(
      { title: 'graduation proposal', body: text.slice(0, 4000), verifyCmd: why.slice(0, 2000) },
      { secretPolicy: this.live('secretPolicy') },
    );
    if (preparedProposal.rejected) {
      throw new MemoryRejectedError(`a graduation proposal contains a high-confidence secret (${preparedProposal.redactions.join(', ')})`);
    }
    if (preparedProposal.instructionLike || preparedProposal.indexEcho) {
      throw new MemoryRejectedError('a graduation proposal must not contain instruction-like or index-echo text');
    }
    const safeText = preparedProposal.body;
    const safeWhy = preparedProposal.verifyCmd ?? '';
    if (safeText.length === 0) throw new MemoryRejectedError('a graduation proposal needs the text it proposes');
    if (safeWhy.length === 0) throw new MemoryRejectedError('a graduation proposal needs its evidence');
    const proposalRedactions = [...new Set(Array.isArray(preparedProposal.redactions) ? preparedProposal.redactions : [])];

    const span = this.hitWorkspaces(id);
    const proposal = {
      memoryId: id,
      revision: Number(head.row.revision),
      text: safeText,
      why: safeWhy,
      state: 'proposed',
      span,
      at: this.now(),
      mu: this.muNow(),
    };
    // Kept on the entry's lineage rather than in a new table: a proposal is a fact about this memory, and a table of
    // proposals would need its own lifecycle, its own inheritance and its own cleanup for no additional truth.
    const lineage = parseJsonObject(head.row.lineage);
    const proposals = Array.isArray(lineage.proposals) ? lineage.proposals : [];
    proposals.push(proposal);
    const currentFlags = parseJsonArray(head.row.flags);
    const nextFlags =
      proposalRedactions.length > 0 && !currentFlags.includes('secret-redacted')
        ? [...currentFlags, 'secret-redacted']
        : currentFlags;
    if (proposalRedactions.length > 0) {
      this.db
        .prepare('UPDATE memory SET lineage = ?, flags = ? WHERE id = ? AND revision = ?')
        .run(JSON.stringify({ ...lineage, proposals: proposals.slice(-8) }), JSON.stringify(nextFlags), id, Number(head.row.revision));
    } else {
      this.db
        .prepare('UPDATE memory SET lineage = ? WHERE id = ? AND revision = ?')
        .run(JSON.stringify({ ...lineage, proposals: proposals.slice(-8) }), id, Number(head.row.revision));
    }
    this.audit.append('graduate', { id, text: proposal.text, span }, { sync: true });
    return { proposal, span, ...(proposalRedactions.length > 0 ? { redactions: proposalRedactions } : {}) };
  }

  /**
   * Merge near-duplicate entries into one.
   *
   * Two facts that say the same thing differently are worse than one: they split
   * the ranking, they both take an index line, and a correction has to be applied
   * twice. Dedupe on the write path only catches byte-identical or same-title
   * writes, so the realistic case — "we wrote this twice, months apart, with
   * different words" — needs an explicit operation.
   *
   * The sources are **superseded, never deleted**: their history stays readable
   * and `get(id)` keeps working, which is what makes a merge reviewable later.
   *
   * Verification is not inherited: if the merged entry's text changes, the target
   * goes back to `candidate` through the same path as any other edit.
   *
   * @param input - `targetId`, `sourceIds[]`, `expectedRevisions[]` (optional,
   *   aligned with target-then-sources order), `title`, `body`, `actor`, `reason`.
   * @returns `{entry, merged: string[], revision}`.
   */
  merge(input) {
    this.#assertWritable();
    const targetId = typeof input?.targetId === 'string' ? input.targetId : undefined;
    if (targetId === undefined) throw new MemoryRejectedError('merge requires targetId');
    const sourceIds = Array.isArray(input?.sourceIds) ? [...new Set(input.sourceIds)] : [];
    if (sourceIds.length === 0) throw new MemoryRejectedError('merge requires at least one sourceId');
    if (sourceIds.includes(targetId)) throw new MemoryRejectedError('a merge cannot list the target as its own source');

    const now = this.now();
    const target = this.#headRow(targetId);
    if (target === undefined || target.status !== 'active') throw new MemoryNotFoundError(targetId);
    const sources = sourceIds.map((id) => {
      const head = this.#headRow(id);
      if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
      return { id, head };
    });
    // 8.6.238 (round 293): an archived entry is one a person deliberately set aside; merging it (as target or source)
    // would turn it into a superseded ghost — the old archived_at stayed on the source and archivedEntries listed it
    // for a "restore" that returned a superseded entry. Merge only live entries; restore an archived one first.
    if (target.row.archived_at !== null && target.row.archived_at !== undefined) {
      throw new MemoryRejectedError(`merge cannot include archived entry ${targetId}; restore it before merging`);
    }
    for (const source of sources) {
      if (source.head.row.archived_at !== null && source.head.row.archived_at !== undefined) {
        throw new MemoryRejectedError(`merge cannot include archived entry ${source.id}; restore it before merging`);
      }
    }

    // Optimistic lock, when the caller supplies revisions (target first, then
    // sources in the order given). A stale expectation aborts before any write.
    const expected = Array.isArray(input.expectedRevisions) ? input.expectedRevisions : [];
    const expectedList = [Number(target.row.revision), ...sources.map((source) => Number(source.head.row.revision))];
    expectedList.forEach((actual, index) => {
      const wanted = expected[index];
      if (Number.isSafeInteger(wanted) && wanted !== actual) {
        throw new RevisionConflictError(index === 0 ? targetId : sourceIds[index - 1], wanted, actual);
      }
    });

    // Union the metadata first: the merged entry should carry every tag and entity
    // either side had, or the merge loses searchability.
    const asArray = (value) => {
      try {
        const parsed = JSON.parse(value ?? '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const unionTags = (rows) => [...new Set(rows.flatMap((row) => asArray(row.tags)))];
    const unionEntities = (rows) => [...new Set(rows.flatMap((row) => asArray(row.entities)))];
    const rows = [target.row, ...sources.map((source) => source.head.row)];
    const tags = unionTags(rows);
    const entities = unionEntities(rows);

    // What the merged entry inherits from all of its parents at once.
    //
    // A merge has N parents, so every inherited field has to be decided against all of them rather than copied
    // from the survivor. `compositeInheritance` also refuses merges that would destroy information: two
    // procedures reaching the same outcome by different steps are a fallback for each other, not duplicates.
    const inherited = compositeInheritance(rows, {
      operation: 'merge',
      reason: typeof input.reason === 'string' ? input.reason : null,
    });
    if (inherited.refusal !== undefined) {
      throw new MemoryRejectedError(`merge refused: ${inherited.refusal}`);
    }
    const change = changeKind(input.change);

    // **One transaction for the whole merge.**
    //
    // It used to commit three times: `update()` committed the target's new revision, a bare UPDATE touched the usage
    // counters outside any transaction, and a third transaction superseded the sources. A failure between them left a
    // half-merged store — the target already rewritten, the sources still live and injectable — which duplicates
    // instead of consolidating and cannot be undone without manual repair.
    //
    // `withTransaction` nests through savepoints, so wrapping the whole operation is safe even though `update()`
    // opens its own.
    const entry = withTransaction(this.db, () => {
      // A content change goes through update(), so it lands as a candidate unless
      // the text is a previously verified revision.
      const updated = this.update(targetId, {
        scope: input.scope ?? target.row.scope,
        scopeKey: input.scopeKey ?? target.row.scope_key,
        scopeLabel: input.scopeLabel ?? target.row.scope_label,
        title: typeof input.title === 'string' ? input.title : target.row.title,
        body: typeof input.body === 'string' ? input.body : target.row.body,
        tags,
        entities,
        trustSource: 'tool',
        expectedRevision: Number(target.row.revision),
        // The composite inheritance, handed through so `update()` writes it in the same revision.
        change,
        aliases: inherited.aliases,
        evidence: inherited.evidence,
        lineage: inherited.lineage,
        strength: input.strength ?? inherited.strength,
        exceptions: input.exceptions ?? inherited.exceptions,
        // **These two are the whole point of the aggregation, and they used to be computed and thrown away.**
        //
        // Without `status`, merging a verified entry with a candidate produced a verified one — laundering an
        // unverified claim into a fact by folding it into something better established. Without `muBorn`, the merged
        // entry took the survivor's age instead of the oldest parent's, so merging made knowledge look newer than it
        // is and let it skip the decay it had already earned.
        status: input.status ?? inherited.status,
        muBorn: input.muBorn ?? inherited.muBorn,
        // Note (reviewer-r93 N4): merges union machine flags (existing contract, tested by "a merge unions machine
        // flags"). A parent's instruction-like flag is carried onto the merged entry; not changed in 8.6.53.
        flags: input.flags ?? inherited.flags,
        hitSessions: input.hitSessions ?? inherited.hitSessions,
        revisionReason: typeof input.reason === 'string' ? input.reason : 'merge',
      });
    const merged = updated.entry;

    // Exposure is the product of several parents, so it is aggregated rather than left at the target's value.
    //
    // **The maximum, not the sum.** A merge happens between near-duplicates, and near-duplicates are returned
    // together for the same queries — so adding their counts would charge one occasion twice. Max answers the
    // question the number is actually used for: how many separate occasions did this knowledge come up.
    const usageOf = (id) =>
      this.db.prepare('SELECT inject_count, read_count, hit FROM memory_usage WHERE id = ?').get(id) ?? {
        inject_count: 0,
        read_count: 0,
        hit: 0,
      };
    const usages = [targetId, ...sourceIds].map(usageOf);
    // 8.6.249 (round 304): the merged entry was last needed when any of its parents was. inject_count, read_count,
    // hit and last_* were already aggregated below, but the use stamp mu_active stayed the target's own value — NULL
    // when the target had never been used — so muPositions().sinceActive reported "never used" (or an older reading)
    // for a merged entry whose usageReport showed inherited counts and a later lastReadAt. Take MAX(mu_active) over
    // the parents too (SQLite MAX ignores NULLs, so all-NULL parents keep NULL: merging never invents a use).
    this.db
      .prepare(
        `UPDATE memory_usage
            SET inject_count = ?, read_count = ?, hit = ?,
                last_injected_at = (SELECT MAX(last_injected_at) FROM memory_usage WHERE id IN (${[targetId, ...sourceIds].map(() => '?').join(',')})),
                last_read_at     = (SELECT MAX(last_read_at)     FROM memory_usage WHERE id IN (${[targetId, ...sourceIds].map(() => '?').join(',')})),
                mu_active        = (SELECT MAX(mu_active)        FROM memory_usage WHERE id IN (${[targetId, ...sourceIds].map(() => '?').join(',')}))
          WHERE id = ?`,
      )
      .run(
        usages.reduce((most, row) => Math.max(most, Number(row.inject_count ?? 0)), 0),
        usages.reduce((most, row) => Math.max(most, Number(row.read_count ?? 0)), 0),
        usages.reduce((most, row) => Math.max(most, Number(row.hit ?? 0)), 0),
        // The most recent sighting of any parent: the merged entry was last needed when any of its parts was.
        targetId,
        ...sourceIds,
        targetId,
        ...sourceIds,
        targetId,
        ...sourceIds,
        targetId,
      );

    const mergedAt = `${targetId}@${merged.revision}`;
    // The supersede step is already inside the merge's transaction (opened above), so it must not open its own —
    // and it must return the entry, because that is what the transaction's value is.
    for (const source of sources) {
      this.db
        .prepare(
          `UPDATE memory SET status = 'superseded', valid_to = ?, superseded_by = ?, updated_at = ?
           WHERE id = ? AND revision = ?`,
        )
        .run(now, mergedAt, now, source.id, Number(source.head.row.revision));
      this.db.prepare('UPDATE memory_head SET status = ? WHERE id = ?').run('superseded', source.id);
    }
    // 8.6.245 (round 300): every source a merge supersedes is one world-moved event (ln2 each) — the documented
    // `superseded` term in the μ equation was never called before this. The target was written by update() above;
    // set its processed reading to the post-supersede clock so the consolidated entry's drift starts at zero.
    // 8.6.255 (round 310): this is the merge's only clock advance even when the caller declares change:'claim'|'reversal'
    // — update() leaves the clock and anchor alone because merge passes an explicit muBorn (oldest-parent rule), and
    // the declared change is recorded on the revision's lineage only. The merged entry's age, position and anchor stay
    // those of its parents; no recall-like anchor reset happens.
    if (sources.length > 0) {
      const finalMu = this.#advanceMu({ superseded: sources.length, reason: 'merge', now });
      this.db
        .prepare('UPDATE memory SET mu_processed = ? WHERE id = ? AND revision = ?')
        .run(finalMu, targetId, Number(merged.revision));
    }
    this.#recomputeTokenStats();
    this.bumpIndexRev();
    return this.get(targetId).entry;
    });

    this.audit.append(
      'merge',
      {
        targetId,
        sources: sourceIds,
        revision: entry.revision,
        bytes: Buffer.byteLength(entry.title) + Buffer.byteLength(entry.body),
        actor: input.actor ?? 'tool',
        reason: input.reason ?? null,
      },
      { sync: true },
    );
    return { entry, merged: sourceIds, revision: entry.revision };
  }

  /**
   * Insert many entries in one transaction, skipping the per-write duplicate
   * search. This is the import and benchmark path: the caller owns dedupe
   * (imports are all candidates, and a benchmark seeds synthetic rows).
   *
   * Why it exists: a bulk import of a thousand files otherwise pays a
   * similarity query and a commit per row; at 10k rows the real write path
   * costs about 22 ms per row, which turns a routine import into a minute-long
   * tool call.
   *
   * @param entries - `{kind, scope, scopeKey, scopeLabel, title, body, tags,
   *   entities, status, trustSource, evidence, sourceSession, sourceEvent}`.
   * @param options - `source` for the audit line.
   * @returns the new ids, in order.
   */
  writeMany(entries, options = {}) {
    this.#assertWritable();
    if (!Array.isArray(entries) || entries.length === 0) return [];
    const now = this.now();
    const ids = [];
    // 8.6.49 (round 91, reviewer-r89 N3): the import audit line records what the sanitiser did across the batch —
    // total redactions (same measure as the single-write audit) and the detected flags — instead of only count/source.
    let redactions = 0;
    const auditFlags = new Set();
    // 8.6.244 (round 299): summed novelty over the batch, used to advance μ once (see after the loop).
    let accretionTotal = 0;
    withTransaction(this.db, () => {
      for (const input of entries) {
        const prepared = prepareForStorage(input, { secretPolicy: this.live('secretPolicy') });
        if (prepared.rejected) {
          throw new MemoryRejectedError(
            `memory contains a high-confidence secret (${prepared.redactions.join(', ')}) and secretPolicy is "reject"`,
          );
        }
        if (prepared.scopeKeyUnsafe === true) {
          throw new MemoryRejectedError('scopeKey must not contain a high-confidence secret or instruction-like text');
        }
        // 8.6.227 (round 280): a bad id refuses the whole batch (the surrounding transaction rolls back).
        if (input.id !== undefined) assertSafeMemoryId(input.id, prepared.idUnsafe === true);
        if (prepared.title.length === 0 || prepared.body.length === 0) {
          throw new MemoryRejectedError('memory title and body must not be empty');
        }
        redactions += prepared.redactions.length;
        for (const flag of prepared.flags) auditFlags.add(flag);
        const id = input.id ?? newMemoryId(now);
        const status = 'active';
        const trustSource = prepared.trustSource ?? input.trustSource ?? 'import';
        this.#insertRevision({
          id,
          revision: 1,
          scope: input.scope ?? 'workspace',
          scopeKey: prepared.scopeKey ?? input.scopeKey,
          scopeLabel: prepared.scopeLabel ?? '',
          title: prepared.title,
          titleNorm: normalizeTitle(prepared.title),
          body: prepared.body,
          tags: prepared.tags,
          entities: prepared.entities,
          // 8.6.220 (round 273): the bulk/import path used to drop aliases (the column took its [] default even when
          // the caller supplied them; importMarkdown now restores them from the document). Store the PREPARED list so
          // it has passed the secret / instruction scan, the same way write() does since 8.6.219.
          aliases: Array.isArray(prepared.aliases) ? prepared.aliases : [],
          status,
          trustSource,
          // `prepared.flags` only carries what the sanitiser detected. A caller that knows something else about the
          // entry — an importer knows where it came from — must be able to say so, or the origin is discarded between
          // the reader and the row.
          flags: flagsForStorage(prepared.flags, input.flags),
          // The ancestor chain, for imports. Dropping it here was silently flattening every migration into rows that
          // claim to have appeared from nowhere.
          lineage: prepared.lineage ?? {},
          class: input.class === 'boundary' || input.class === 'procedure' ? input.class : 'episode',
          // 8.6.42 (reviewer-r81 N6 follow-up): the bulk/import path used to drop strength and exceptions for a
          // boundary (the columns took their defaults), so a bulk-imported boundary silently lost its carve-outs and
          // the single-line gate never saw its list. Carry both the way write() does; #insertRevision validates them.
          strength: input.strength === 'soft' || input.strength === 'advisory' ? input.strength : 'hard',
          exceptions: Array.isArray(prepared.exceptions) ? prepared.exceptions : [],
          // 8.6.221 (round 274): store the prepared class fields instead of the raw caller values so a bulk write /
          // import cannot bypass the secret scan or the instruction-like gate through goal / steps / exceptions / …
          // (the aliases line above already does the same since 8.6.220).
          whenCondition: prepared.whenCondition ?? null,
          attempt: prepared.attempt ?? null,
          next: prepared.next ?? null,
          outcome: prepared.outcome ?? null,
          // 8.6.44 (round 86): the bulk/import path also dropped the class-specific shapes — a boundary lost its
          // constraint, a procedure its goal / steps / verify command, an episode its when / attempt / outcome / next
          // (all defaulted to null). Carry them the way write() does — from the sanitizer-prepared values above. This is what makes export → import keep what a memory says.
          goal: prepared.goal ?? null,
          outcomeKey: prepared.outcomeKey ?? null,
          steps: Array.isArray(input.steps) ? prepared.steps : null,
          verifyCmd: prepared.verifyCmd ?? null,
          validFrom: Number.isFinite(input.validFrom) ? input.validFrom : now,
          validTo: Number.isFinite(input.validTo) ? input.validTo : null,
          supersedes: null,
          evidence: prepared.evidence ?? {},
          sourceSession: prepared.sourceSession ?? null,
          // 8.6.222 (round 275): the bulk path now stores the prepared session title too (was left NULL).
          sourceSessionTitle: prepared.sourceSessionTitle ?? null,
          // 8.6.223 (round 276): bulk writes carry the prepared hit set too (previously left at its [] default).
          hitSessions: Array.isArray(prepared.hitSessions) ? prepared.hitSessions : [],
          sourceEvent: Number.isSafeInteger(input.sourceEvent) ? input.sourceEvent : null,
          pinned: input.pinned === true ? 1 : 0,
          contentHash: createHash('sha256')
            .update(`${normalizeTitle(prepared.title)}\n${normalizeText(prepared.body)}`, 'utf8')
            .digest('hex'),
          createdAt: now,
          now,
          verifiedBy: status === 'active' ? (prepared.verifiedBy ?? input.verifiedBy ?? trustSource) : null,
          verifiedAt: status === 'active' ? now : null,
        });
        // The provenance tree, same as a single write. An import has no session to derive it from, so the caller
        // computes the chain and it is attached here — otherwise every imported row is a memory of unknown origin.
        if (typeof input.path === 'string' && input.path !== '') {
          // 8.6.224 (round 277): the prepared chain, path and nodeId all describe the same tree position.
          this.#attachProvenance(id, 1, prepared.provenance ?? input.provenance, prepared.nodeId ?? null, prepared.path ?? input.path, now);
        }
        // 8.6.244 (round 299): a bulk import is one growth event. Measure each stored entry's novelty against the
        // live corpus (earlier rows in this batch are already visible), then advance the clock once after the loop
        // by log(1 + Σ novelty) — the log shape that keeps a large intake from instantly ageing the whole store
        // instead of summing one log increment per entry.
        accretionTotal += this.#noveltyOf(prepared.title, prepared.body, id);
        ids.push(id);
      }
      // 8.6.244 (round 299): writeMany (Markdown import / bulk) used to leave mu_born and mu_processed NULL, insert
      // no memory_usage row and never move the clock. Stamp every imported row with the batch's reading and anchor.
      const mu = this.#advanceMu({ add: ids.length, accretion: accretionTotal, reason: 'import', now });
      for (const id of ids) this.#stampBirthMu(id, mu);
      this.bumpIndexRev();
    });
    this.audit.append(
      'import',
      { count: ids.length, source: options.source ?? 'bulk', redactions, flags: [...auditFlags] },
      { sync: true },
    );
    return ids;
  }

  /**
   * Read one memory: the current revision plus, optionally, every revision and
   * its edges.
   * @param id - memory id.
   * @param options - `revision`, `includeHistory` (default true), `ord` (internal).
   * @returns `{entry, history, edges}`.
   */
  get(id, options = {}) {
    let row;
    if (Number.isSafeInteger(options.revision)) {
      row = this.db.prepare('SELECT * FROM memory WHERE id = ? AND revision = ?').get(id, options.revision);
    } else if (Number.isSafeInteger(options.ord)) {
      row = this.db.prepare('SELECT * FROM memory WHERE ord = ?').get(options.ord);
    } else {
      const head = this.#headRow(id);
      row = head?.row;
    }
    if (row === undefined) throw new MemoryNotFoundError(id);
    const includeHistory = options.includeHistory !== false;
    const history = includeHistory
      ? this.db
          .prepare('SELECT * FROM memory WHERE id = ? ORDER BY revision ASC')
          .all(id)
          .map((entry) => {
            const mapped = mapRow(entry);
            delete mapped.body;
            return mapped;
          })
      : [];
    return { entry: mapRow(row), history };
  }


  /**
   * Read the revision of one memory that was current at a past instant.
   *
   * Same temporal predicate as `search()` with `asOf`: the revision's event-time interval [valid_from, valid_to)
   * covers the instant, it had been recorded by then (recorded_at <= asOf), and it had not been deleted by then
   * (deleted_at is null or later than asOf). Among the revisions satisfying that, the highest revision is the one that
   * was current. Unknown ids still throw MemoryNotFoundError; an id that existed only later — or was already closed or
   * deleted by the instant — has no revision to show, so the answer is `{ entry: undefined, history: [], asOf }`
   * rather than the present head. Read-only: callers decide whether a historical read counts as usage.
   */
  getAsOf(id, asOf, options = {}) {
    if (!Number.isFinite(asOf)) throw new Error('asOf must be a finite timestamp');
    const all = this.get(id, { includeHistory: true }).history;
    // Closed deletion intervals (schema v23): restoring clears `deleted_at`, so the record of the gap lives in
    // memory_absence. An instant inside a deleted gap had no current revision, even though the entry is back now.
    let gaps = [];
    try {
      gaps = this.db.prepare("SELECT start_at, end_at FROM memory_absence WHERE id = ? AND kind = 'deleted'").all(id);
    } catch {
      /* a pre-v23 database opened read-only has no absence table yet; the column predicate below still applies */
    }
    const insideDeletedGap = gaps.some((gap) => Number(gap.start_at) <= asOf && Number(gap.end_at) > asOf);
    let chosen;
    if (!insideDeletedGap) {
      for (const revision of all) {
        if (revision.recordedAt > asOf) continue;
        if (revision.validFrom > asOf) continue;
        if (revision.validTo !== null && revision.validTo !== undefined && revision.validTo <= asOf) continue;
        if (revision.deletedAt !== null && revision.deletedAt !== undefined && revision.deletedAt <= asOf) continue;
        if (chosen === undefined || revision.revision > chosen.revision) chosen = revision;
      }
    }
    if (chosen === undefined) return { entry: undefined, history: [], asOf };
    const result = this.get(id, { revision: chosen.revision, includeHistory: options.includeHistory !== false });
    return { ...result, asOf };
  }

  /**
   * Pin or unpin the head revision.
   * @param id - memory id.
   * @param pinned - target state.
   * @param actor - who asked.
   */
  setPinned(id, pinned, actor = 'panel') {
    this.#assertWritable();
    const head = this.#headRow(id);
    if (head === undefined || head.status !== 'active') throw new MemoryNotFoundError(id);
    withTransaction(this.db, () => {
      this.db
        .prepare('UPDATE memory SET pinned = ?, updated_at = ? WHERE id = ? AND revision = ?')
        .run(pinned ? 1 : 0, this.now(), id, Number(head.row.revision));
      this.bumpIndexRev();
    });
    this.audit.append('verify', { id, rev: Number(head.row.revision), pinned: pinned === true, actor }, { sync: true });
    return this.get(id).entry;
  }

  /**
   * Soft-delete, restore, or purge one memory.
   * @param id - memory id.
   * @param options - `mode` (`soft`|`restore`|`purge`), `reason`, `confirm`, `actor`.
   */
  forget(id, options = {}) {
    this.#assertWritable();
    const mode = options.mode ?? 'soft';
    const head = this.#headRow(id);
    if (head === undefined) throw new MemoryNotFoundError(id);
    // 8.6.238 (round 293): a merged-away superseded chain is closed history; soft-delete / restore do not apply to it
    // (purge still may remove the whole chain). Without this, forget() operated on the superseded source row and
    // moved it between deleted and active while memory_head stayed superseded.
    if (mode !== 'purge' && head.status === 'superseded') throw new MemoryNotFoundError(id);
    const now = this.now();

    if (mode === 'purge') {
      if (this.live('allowHardDelete') !== true) {
        throw new MemoryRejectedError('hard delete is disabled; set allowHardDelete:true to permit it');
      }
      if (options.confirm !== id) throw new MemoryRejectedError(`purge requires confirm: "${id}"`);
      const ords = this.db.prepare('SELECT ord FROM memory WHERE id = ?').all(id).map((row) => Number(row.ord));
      withTransaction(this.db, () => {
        // 8.6.251 (round 306): memory_entity.link_count must follow the links that remain. Purging deleted the
        // memory_entity rows of every revision but never adjusted entity.link_count, so an entity's counter kept
        // counting links that no longer existed (and kept growing across revisions/purges). Recompute the counter only
        // for entities this purge unlinks; unrelated entities are untouched.
        const linkedEntityIds = new Set();
        for (const ord of ords) {
          for (const entity of this.db.prepare('SELECT entity_id FROM memory_entity WHERE ord = ?').all(ord)) {
            linkedEntityIds.add(entity.entity_id);
          }
          this.db.prepare('DELETE FROM memory_fts WHERE rowid = ?').run(ord);
          this.db.prepare('DELETE FROM memory_entity WHERE ord = ?').run(ord);
          this.db.prepare('DELETE FROM embedding WHERE ord = ?').run(ord);
        }
        const recountEntity = this.db.prepare(
          'UPDATE entity SET link_count = (SELECT COUNT(*) FROM memory_entity me WHERE me.entity_id = ?) WHERE id = ?',
        );
        for (const entityId of linkedEntityIds) recountEntity.run(entityId, entityId);
      this.db.prepare('DELETE FROM memory WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM memory_head WHERE id = ?').run(id);
      this.db.prepare('DELETE FROM memory_absence WHERE id = ?').run(id);
      // 8.6.250 (round 305): a purge removes the whole entry, including its use telemetry. memory_usage is keyed by
      // id alone and was never deleted here, so a purged entry left an orphan row; writing a new entry with the same
      // id afterwards (write/writeMany accept a caller-supplied id) found that row through #anchorEntrance's upsert,
      // which preserves the usage counters and the use stamp — the brand-new entry reported the purged one's
      // inject_count/read_count/hit, last_* instants and mu_active (usageReport "used" and sinceActive from the old
      // entry) although it had never been injected or read. Soft delete/restore keep the row: the entry still exists.
      this.db.prepare('DELETE FROM memory_usage WHERE id = ?').run(id);
      this.#recomputeTokenStats();
        this.bumpIndexRev();
      });
      this.audit.append('delete', { id, mode, actor: options.actor ?? 'panel', reason: options.reason ?? null }, { sync: true });
      return { id, mode, deleted: true };
    }

    if (mode === 'restore') {
      withTransaction(this.db, () => {
        // Restoring ends a soft deletion. Record [deleted_at, now) before clearing the column (schema v23): the entry was
        // absent during that interval, and an as-of query for that window must keep answering "nothing was current then".
        this.#recordAbsence(id, 'deleted', head.row.deleted_at, now);
        this.db
          .prepare('UPDATE memory SET status = ?, deleted_at = NULL, updated_at = ? WHERE id = ? AND revision = ?')
          .run('active', now, id, Number(head.row.revision));
        this.db.prepare('UPDATE memory_head SET status = ? WHERE id = ?').run('active', id);
        this.bumpIndexRev();
      });
      this.audit.append('delete', { id, mode, actor: options.actor ?? 'panel' }, { sync: true });
      return { id, mode, deleted: false };
    }

    withTransaction(this.db, () => {
      // Re-deleting an already deleted entry keeps the original start: overwriting it would shorten the recorded gap.
      const deletedAt = head.row.status === 'deleted' && head.row.deleted_at !== null && Number.isFinite(Number(head.row.deleted_at)) ? Number(head.row.deleted_at) : now;
      this.db
        .prepare('UPDATE memory SET status = ?, deleted_at = ? WHERE id = ? AND revision = ?')
        .run('deleted', deletedAt, id, Number(head.row.revision));
      this.db.prepare('UPDATE memory_head SET status = ? WHERE id = ?').run('deleted', id);
      this.bumpIndexRev();
    });
    this.audit.append('delete', { id, mode: 'soft', actor: options.actor ?? 'panel', reason: options.reason ?? null }, { sync: true });
    return { id, mode: 'soft', deleted: true };
  }

  /**
   * The entries the injected index may show, in stable order.
   *
   * Archived entries are excluded: archiving is "I know this exists and I am deliberately not using it", and a prompt
   * line is use. The retrieval path (search.filterSql) has always excluded them; this injection path did not, so an
   * entry a person set aside kept arriving in every turn's Index and Rules block (8.6.13).
   *
   * @param options - `scopeKeys`, `now`, `limit`.
   * @returns rows ordered by tier then creation time.
   */
  indexEntries(options) {
    const keys = options.scopeKeys ?? [];
    if (keys.length === 0) return [];
    const now = options.now ?? this.now();
    const limit = wholeOption(options.limit, 500, 1, 5000);
    const placeholders = keys.map(() => '?').join(', ');
    const rows = this.db
      .prepare(
        `SELECT m.id, m.revision, m.class, m.scope, m.title, m.valid_from, m.updated_at, m.pinned, m.created_at, m.outcome
         FROM memory m
         WHERE m.status = 'active'
      AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
      AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
           AND m.deleted_at IS NULL
           AND m.archived_at IS NULL
           AND (m.valid_to IS NULL OR m.valid_to > ?)
           AND m.valid_from <= ?
           AND m.scope_key IN (${placeholders})
         ORDER BY m.pinned DESC, m.created_at ASC, m.ord ASC
         LIMIT ?`,
      )
      .all(now, now, ...keys, limit);
    return rows.map((row) => ({
      id: row.id,
      revision: Number(row.revision),
      class: row.class,
      scope: row.scope,
      title: row.title,
      validFrom: Number(row.valid_from),
      updatedAt: Number(row.updated_at),
      pinned: Number(row.pinned) === 1,
      // The index needs one clause of context for an episode; everything else stays out.
      outcome: row.outcome ?? null,
    }));
  }

  /**
   * How many entries the injected index would show without a limit. Used for
   * the honest "N shown of M" footer.
   * @param scopeKeys - read scope keys.
   * @param now - reference time.
   */
  countIndex(scopeKeys, now = this.now()) {
    if (scopeKeys.length === 0) return 0;
    const marks = scopeKeys.map(() => '?').join(', ');
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM memory m
           WHERE m.status = 'active'
             AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
             AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
             AND m.deleted_at IS NULL
             AND m.archived_at IS NULL
             AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ? AND m.scope_key IN (${marks})`,
        )
        .get(now, now, ...scopeKeys)?.n ?? 0,
    );
  }

  /**
   * How many entries in these scopes are waiting for a human.
   *
   * This is what the injected section reports. Verified-only injection has a
   * failure mode the user cannot see: a fact the model wrote at midnight is simply
   * absent at 9 a.m., and "never saved" looks exactly like "saved but gated". One
   * number in the prompt is enough to tell those apart, and it costs nothing when
   * the queue is empty.
   *
   * @param scopeKeys - explicit scope keys (never a wildcard).
   * @returns the count of candidate and disputed entries.
   */
  /**
   * How many entries in these scopes a person might want to look at.
   *
   * It used to count `candidate`, which was the review queue. Nothing produces candidates any more, so that number was
   * permanently zero — a badge that never lights up teaches the reader that the feature is dead.
   *
   * Two callers want different answers, and the difference is the point:
   *
   *   - the **panel badge** counts what a person set aside *and* what the store quarantined, because both are things
   *     they may want to open the panel and deal with;
   *   - the **prompt notice** counts only what was quarantined. An archived entry was put away deliberately by the person
   *     reading it; announcing it on every turn would be reminding them of a decision they already made. A disputed
   *     entry is different: the store withheld it on its own, and a reader deserves to know something was kept back.
   *
   * @param scopeKeys - explicit scope keys (never a wildcard).
   * @param options - `kinds` to restrict, `archived` (default true) to include what was set aside.
   * @returns the count.
   */
  countAttention(scopeKeys, options = {}) {
    if (scopeKeys.length === 0) return 0;
    const now = options.now ?? this.now();
    const kinds = Array.isArray(options.kinds) && options.kinds.length > 0 ? options.kinds : undefined;
    // Quarantine is a flag, not a status: text that reads like an order, or an entry produced by echoing the index
    // back into the store. Both are withheld from retrieval, so both are things a person may want to know about.
    const quarantined =
      `(COALESCE(m.flags, '[]') LIKE '%"instruction-like"%' OR COALESCE(m.flags, '[]') LIKE '%"index-echo"%')`;
    const withArchived = options.archived !== false;
    const marks = scopeKeys.map(() => '?').join(', ');
    const kindClause = kinds === undefined ? '' : ` AND m.class IN (${kinds.map(() => '?').join(', ')})`;
    // Round 288 (8.6.233): archived:false means what the quarantine gate alone keeps out of retrieval — an entry the
    // person archived is already set aside and is not also announced as withheld (aligns with search's withheld count).
    const statusClause = withArchived
      ? `(m.archived_at IS NOT NULL OR ${quarantined})`
      : `(${quarantined} AND m.archived_at IS NULL)`;
    return Number(
      this.db
        .prepare(
           `SELECT COUNT(*) AS n FROM memory m
           WHERE ${statusClause} AND m.deleted_at IS NULL
             AND (m.valid_to IS NULL OR m.valid_to > ?)
             AND m.valid_from <= ?
             AND m.scope_key IN (${marks})${kindClause}`,
        )
        .get(now, now, ...scopeKeys, ...(kinds ?? [])).n,
    );
  }


  /**
   * Verified rules for the rules block, newest last.
   * @param options - `scopeKeys`, `now`, `limit`.
   */
  ruleEntries(options) {
    const keys = options.scopeKeys ?? [];
    if (keys.length === 0) return [];
    const now = options.now ?? this.now();
    const placeholders = keys.map(() => '?').join(', ');
    return this.db
      .prepare(
        `SELECT m.id, m.title, m.updated_at
         FROM memory m
         WHERE m.status = 'active' AND m.class = 'boundary'
      AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
      AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
           AND m.deleted_at IS NULL
           AND m.archived_at IS NULL
           AND (m.valid_to IS NULL OR m.valid_to > ?)
           AND m.valid_from <= ?
           AND m.scope_key IN (${placeholders})
         ORDER BY m.pinned DESC, m.created_at ASC
         LIMIT ?`,
      )
      .all(now, now, ...keys, wholeOption(options.limit, 40, 1, 500))
      .map((row) => ({ id: row.id, title: row.title, updatedAt: Number(row.updated_at) }));
  }

  /**
   * How many verified rules the rules block could list, without the fetch limit.
   *
   * 8.6.263 (round 318): the block fetches at most 24 rules for its 12 rule lines, and its footer used to subtract
   * the rendered lines from that capped list — a store with 30 rules reported "+12 more rules" while 18 were hidden.
   * Same predicate as ruleEntries (active, unarchived, currently valid boundaries with no quarantine flag), counted
   * over every matching row, so the footer can state the real remaining number.
   *
   * @param scopeKeys - read scope keys.
   * @param now - reference time.
   */
  countRules(scopeKeys, now = this.now()) {
    if (scopeKeys.length === 0) return 0;
    const marks = scopeKeys.map(() => '?').join(', ');
    return Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM memory m
           WHERE m.status = 'active' AND m.class = 'boundary'
             AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
             AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
             AND m.deleted_at IS NULL
             AND m.archived_at IS NULL
             AND (m.valid_to IS NULL OR m.valid_to > ?)
             AND m.valid_from <= ?
             AND m.scope_key IN (${marks})`,
        )
        .get(now, now, ...scopeKeys)?.n ?? 0,
    );
  }

  /**
   * Every scope key the database knows. Used by the owner-only panel and the
   * Markdown export, which are administrative views rather than session reads.
   * @returns distinct scope keys.
   */
  /**
   * The scopes the agent was most recently given, for surfaces that describe "this
   * conversation" rather than "everything stored".
   *
   * Derived from the last system-prompt assembly rather than from a client session id: the
   * sidebar footer is global chrome with no session, but the Host already records which
   * scope key each assembly served. Falls back to every stored scope when nothing has been
   * assembled yet, which is the honest answer — with no history there is no "current".
   *
   * @returns the key list, most specific first.
   */
  /**
   * The most recent recorded injection, whichever surface produced it.
   *
   * Exists so `doctor` can answer "is memory actually reaching the model" without re-deriving
   * the query: a store full of entries with an all-zero injection history is the failure worth
   * naming, and it used to take a hand-written diagnostic script to see it.
   *
   * @returns the newest `request_stat` row, or `undefined` before the first assembly.
   */
  lastInjection() {
    const row = this.db
      .prepare(
        `SELECT ts, session_id, scope_key, section_bytes, entries_listed, entries_hidden, source, cwd
           FROM request_stat ORDER BY id DESC LIMIT 1`,
      )
      .get();
    if (row === undefined) return undefined;
    return {
      ts: row.ts,
      sessionId: row.session_id ?? null,
      scopeKey: row.scope_key ?? null,
      bytes: row.section_bytes,
      listed: row.entries_listed,
      hidden: row.entries_hidden,
      // Rows written before schema v4 have no source and were all the index section.
      source: row.source ?? 'section',
      cwd: row.cwd ?? null,
    };
  }

  /**
   * Remember the conversation whose prompt is being assembled, for surfaces that have no session handle.
   *
   * Written on every top-level prompt assembly, including when `recallMode` is `off` (where no injection row is
   * recorded). Only the four facts the card/panel need are stored; no memory content and no credentials.
   */
  noteActiveConversation(row) {
    try {
      if (row === null || typeof row !== 'object' || typeof row.sessionId !== 'string' || row.sessionId.length === 0) return;
      const payload = JSON.stringify({
        sessionId: row.sessionId,
        scopeKey: typeof row.scopeKey === 'string' ? row.scopeKey : null,
        scopeKeys: Array.isArray(row.scopeKeys) ? row.scopeKeys.filter((key) => typeof key === 'string') : [],
        cwd: typeof row.cwd === 'string' ? row.cwd : null,
      });
      if (readMeta(this.db, META_KEYS.activeConversation) === payload) return;
      writeMeta(this.db, META_KEYS.activeConversation, payload);
    } catch {
      /* remembering the active conversation is best effort; it must never fail a prompt assembly */
    }
  }

  #activeConversation() {
    const raw = readMeta(this.db, META_KEYS.activeConversation);
    if (typeof raw !== 'string' || raw.length === 0) return undefined;
    try {
      const parsed = JSON.parse(raw);
      if (parsed === null || typeof parsed !== 'object' || typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) return undefined;
      return parsed;
    } catch {
      return undefined;
    }
  }

  activeScopeKeys() {
    const active = this.#activeConversation();
    // 8.6.188: an explicit scopeKeys array on the active conversation is authoritative, including an empty one.
    // Before this, length 0 fell through to the newest request_stat row or to allScopeKeys() — widening an empty
    // read set into every stored scope. `noteActiveConversation` always records the array (string entries only);
    // an old payload without an array still uses the fallbacks below.
    if (active !== undefined && Array.isArray(active.scopeKeys)) {
      return active.scopeKeys.filter((key) => typeof key === 'string' && key !== '');
    }
    const row = this.db
      .prepare(
        `SELECT session_id, scope_key FROM request_stat
          WHERE source = 'section' AND scope_key IS NOT NULL
          ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get();
    if (row === undefined || typeof row.scope_key !== 'string') return this.allScopeKeys();
    // The workspace key is what the assembly chose; the read set around it is the session,
    // the workspace and the project (plus global when enabled). Rebuild that shape instead
    // of returning the single key, so counts match what the prompt actually carried.
    const keys = [];
    if (typeof row.session_id === 'string') keys.push(`session:${row.session_id}`);
    keys.push(row.scope_key);
    if (row.scope_key.startsWith('workspace:')) {
      keys.push(row.scope_key.replace(/^workspace:/, 'project:'));
    }
    keys.push('global:');
    return keys;
  }

  /**
   * The session the most recent prompt assembly served, and the scope key it used.
   *
   * Surfaces outside the session (the panel, the sidebar card) have no session id of their
   * own, but they do need to act on "this conversation" — for the memory-boundary selector
   * that means knowing which conversation to save the choice against.
   *
   * @returns `{sessionId, scopeKey}`, or `undefined` before the first assembly.
   */
  activeSession() {
    const active = this.#activeConversation();
    if (active !== undefined) {
      return {
        sessionId: active.sessionId,
        scopeKey: typeof active.scopeKey === 'string' ? active.scopeKey : null,
        cwd: typeof active.cwd === 'string' ? active.cwd : undefined,
      };
    }
    const row = this.db
      .prepare(
        `SELECT session_id, scope_key, cwd FROM request_stat
          WHERE source = 'section' AND scope_key IS NOT NULL
          ORDER BY ts DESC, id DESC LIMIT 1`,
      )
      .get();
    if (row === undefined || typeof row.session_id !== 'string') return undefined;
    return {
      sessionId: row.session_id,
      scopeKey: row.scope_key,
      cwd: typeof row.cwd === 'string' ? row.cwd : undefined,
    };
  }

  /**
   * The memory boundary a person chose for one conversation, if any.
   * @param sessionId - the session.
   * @returns the stored mode, or `undefined`.
   */
  getSessionScope(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    const row = this.db.prepare('SELECT mode FROM session_scope WHERE session_id = ?').get(sessionId);
    return typeof row?.mode === 'string' ? row.mode : undefined;
  }

  /**
   * Remember (or clear) one conversation's memory boundary.
   *
   * `auto` is not stored: it means "no choice", and keeping a row that says so would let a
   * future default change go unnoticed. Passing `undefined`/`auto` deletes the row.
   *
   * @param sessionId - the session.
   * @param mode - one of the write modes, or `auto` to forget the choice.
   * @returns the mode now in force, or `undefined` when the row was removed.
   */
  setSessionScope(sessionId, mode) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    if (mode === undefined || mode === 'auto') {
      this.db.prepare('DELETE FROM session_scope WHERE session_id = ?').run(sessionId);
      return undefined;
    }
    this.db
      .prepare(
        `INSERT INTO session_scope (session_id, mode, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET mode = excluded.mode, updated_at = excluded.updated_at`,
      )
      .run(sessionId, mode, this.now());
    return mode;
  }

  /**
   * Whether this conversation must never receive a memory section.
   *
   * The memory manager is the case that matters: a session which curates memory must not have
   * that memory injected into its own prompt, or it judges the content through a prompt the
   * content already shaped. Its access is the tools, which is reading.
   *
   * @param sessionId - the session about to be assembled.
   * @returns the recorded reason, or `undefined` when the session may be injected.
   */
  injectionExemptReason(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return undefined;
    const row = this.db.prepare('SELECT reason FROM injection_exempt WHERE session_id = ?').get(sessionId);
    return typeof row?.reason === 'string' ? row.reason : undefined;
  }

  /**
   * Record that a conversation must never receive a memory section.
   *
   * Written before the first assembly, not after: a manager that has already been injected once
   * has already been shaped. The exemption is a stored fact rather than a property of the call
   * stack so a restart, a resume, or a different code path cannot lose it.
   *
   * @param sessionId - the session.
   * @param reason - why, in words a person reading the database later will understand.
   * @returns true when the row exists afterwards.
   */
  exemptFromInjection(sessionId, reason = 'memory manager') {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    this.db
      .prepare(
        `INSERT INTO injection_exempt (session_id, reason, created_at) VALUES (?, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET reason = excluded.reason`,
      )
      .run(sessionId, String(reason), this.now());
    return true;
  }

  /**
   * Remove an injection exemption.
   * @param sessionId - the session.
   * @returns true when a row was removed.
   */
  allowInjection(sessionId) {
    if (typeof sessionId !== 'string' || sessionId.length === 0) return false;
    const result = this.db.prepare('DELETE FROM injection_exempt WHERE session_id = ?').run(sessionId);
    return Number(result.changes) > 0;
  }

  /** Every session currently exempt from injection. */
  listInjectionExempt() {
    return this.db.prepare('SELECT session_id, reason, created_at FROM injection_exempt ORDER BY created_at').all();
  }

  allScopeKeys() {
    return this.db
      .prepare('SELECT DISTINCT m.scope_key AS key FROM memory m JOIN memory_head h ON h.ord = m.ord')
      .all()
      .map((row) => row.key);
  }

  /**
   * Every head id, newest first. Export iterates this rather than a page.
   * @returns memory ids.
   */
  /**
   * Forget everything in one scope, or the whole store.
   *
   * A privacy request ("delete what you remember about me") is not an exotic
   * operation, and telling the user to go delete a directory by hand is a bad
   * answer. The gate is the same shape as a single purge: the caller has to echo
   * the exact confirmation phrase, and hard deletion additionally needs
   * `allowHardDelete`.
   *
   * @param options - `scopeKey` (omit for every scope), `mode` (`soft`|`purge`),
   *   `confirm`, `actor`, `reason`.
   * @returns `{mode, scopeKey, count}`.
   */
  forgetAll(options = {}) {
    this.#assertWritable();
    const mode = options.mode === 'purge' ? 'purge' : 'soft';
    const scopeKey = typeof options.scopeKey === 'string' && options.scopeKey.length > 0 ? options.scopeKey : undefined;
    const expected = scopeKey === undefined ? CONFIRM_ALL : `forget ${scopeKey}`;
    if (options.confirm !== expected) {
      throw new MemoryRejectedError(`forget-all requires confirm: "${expected}"`);
    }
    if (mode === 'purge' && this.live('allowHardDelete') !== true) {
      throw new MemoryRejectedError('hard delete is disabled; set allowHardDelete:true to permit it');
    }
    // 8.6.241 (round 296): the scope filter reads the current head's scope_key, not every revision's: update() can
    // move an entry to another scope, and the old DISTINCT query over memory then made a forget-all on the old scope
    // delete (and count) entries that had already moved out. A superseded head is closed history and forget() refuses
    // soft delete on it since 8.6.238; a soft forget-all therefore skips closed chains instead of aborting halfway
    // through the loop (earlier entries deleted, later ones untouched, no audit line). Purge still clears every chain.
    const candidateIds =
      scopeKey === undefined
        ? this.allHeadIds()
        : this.db
            .prepare(
              `SELECT h.id FROM memory_head h JOIN memory m ON m.ord = h.ord
                WHERE m.scope_key = ?
                ORDER BY h.revision DESC, h.id ASC`,
            )
            .all(scopeKey)
            .map((row) => row.id);
    const ids = mode === 'purge' ? candidateIds : candidateIds.filter((id) => this.#headRow(id)?.status !== 'superseded');
    for (const id of ids) {
      // One entry at a time keeps the per-entry audit line and the index bump,
      // at the cost of a slower loop — a bulk delete is rare and honesty wins.
      this.forget(id, { mode, confirm: mode === 'purge' ? id : undefined, actor: options.actor ?? 'panel', reason: options.reason });
    }
    this.audit.append(
      'delete',
      { mode: `all:${mode}`, count: ids.length, scopeKey: scopeKey ?? null, actor: options.actor ?? 'panel' },
      { sync: true },
    );
    return { mode, scopeKey: scopeKey ?? null, count: ids.length };
  }

  allHeadIds() {
    return this.db
      .prepare('SELECT id FROM memory_head ORDER BY revision DESC, id ASC')
      .all()
      .map((row) => row.id);
  }

  /**
   * Page over head rows for the panel.
   * @param options - `scopeKeys`, `statuses`, `kinds`, `limit`, `offset`.
   * @returns `{items, total}`.
   */
  list(options = {}) {
    const keys = options.scopeKeys ?? [];
    if (keys.length === 0) return { items: [], total: 0 };
    const statuses = options.statuses ?? ['active'];
    const kinds = Array.isArray(options.kinds) && options.kinds.length > 0 ? options.kinds : null;
    const keyMarks = keys.map(() => '?').join(', ');
    const statusMarks = statuses.map(() => '?').join(', ');
    const kindClause = kinds === null ? '' : ` AND m.class IN (${kinds.map(() => '?').join(', ')})`;
    // `asOf` lists the rows that were current at that instant, with the same temporal predicate as search(): recorded by
    // then, event-time interval covering it, not deleted by then and not inside a recorded deleted gap (schema v23). The
    // `statuses` filter is a statement about the present lifecycle and is skipped for an as-of listing — a revision
    // closed by a later edit still carries `status = 'superseded'` today but was the current one then.
    const asOf = Number.isFinite(options.asOf) ? Number(options.asOf) : undefined;
    // 8.6.261 (round 316): an empty statuses list names no result set. Without asOf the SQLite `IN ()` happened to
    // match nothing; the as-of branch skips the status predicate (status is the present lifecycle), so `statuses: []`
    // with `asOf` used to list every row current then. Keep the closure explicit in both branches.
    const statusClause =
      asOf === undefined ? ` AND m.status IN (${statusMarks})` : statuses.length === 0 ? ' AND 1 = 0' : '';
    // 8.6.198 (round 251): optional "live/injectable" restriction (same predicate as indexEntries / ruleEntries /
    // search): an archived or quarantined row keeps status='active' and valid_to NULL, so a status-only listing still
    // includes it. Omitted/false keeps the administrative listing's existing behaviour.
    // 8.6.234 (round 289): with `asOf`, live must mean live *then*, not live now — search() compares archived_at with
    // the instant and honours closed archived gaps from memory_absence (deleted_at and deleted gaps are already
    // compared in the base as-of predicate above). A row archived or deleted later was still listed by the index at
    // asOf, so the present-time `archived_at IS NULL AND deleted_at IS NULL` clause used to hide it from the historical
    // listing while the same query returned it from search().
    const liveClause =
      options.live === true
        ? asOf === undefined
          ? ` AND m.archived_at IS NULL AND m.deleted_at IS NULL
              AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
              AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'`
          : ` AND (m.archived_at IS NULL OR m.archived_at > ?)
              AND NOT EXISTS (SELECT 1 FROM memory_absence gap WHERE gap.id = m.id AND gap.kind = 'archived' AND gap.start_at <= ? AND gap.end_at > ?)
              AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
              AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'`
        : '';
    const where =
      asOf === undefined
        ? `m.valid_from <= ? AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.scope_key IN (${keyMarks})${statusClause}${kindClause}${liveClause}`
        : `m.valid_from <= ? AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.recorded_at <= ? AND (m.deleted_at IS NULL OR m.deleted_at > ?) ` +
          `AND NOT EXISTS (SELECT 1 FROM memory_absence gap WHERE gap.id = m.id AND gap.kind = 'deleted' AND gap.start_at <= ? AND gap.end_at > ?) ` +
          `AND m.scope_key IN (${keyMarks})${statusClause}${kindClause}${liveClause}`;
    const listNow = Number.isFinite(options.now) ? options.now : this.now();
    const params =
      asOf === undefined
        ? [listNow, listNow, ...keys, ...statuses, ...(kinds ?? [])]
        : [asOf, asOf, asOf, asOf, asOf, asOf, ...keys, ...(kinds ?? []), ...(options.live === true ? [asOf, asOf, asOf] : [])];
    const total = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM memory m
          WHERE ${where}`,
        )
        .get(...params)?.n ?? 0,
    );
    const limit = wholeOption(options.limit, 50, 1, 200);
    const offset = wholeOption(options.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const items = this.db
      .prepare(
      `SELECT m.id, m.revision, m.class, m.scope, m.scope_label, m.title, m.status, m.pinned, m.tags,
      m.valid_from, m.valid_to, m.updated_at, m.created_at, m.source_session,
      substr(m.body, 1, 240) AS snippet
      FROM memory m
      WHERE ${where}
      ORDER BY m.pinned DESC, m.updated_at DESC, m.ord DESC
      LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset)
      .map((row) => ({
        id: row.id,
        revision: Number(row.revision),
        class: row.class,
        scope: row.scope,
        scopeLabel: row.scope_label,
        class: row.class,
        title: row.title,
        status: row.status,
        pinned: Number(row.pinned) === 1,
        tags: JSON.parse(row.tags ?? '[]'),
        validFrom: Number(row.valid_from),
        validTo: row.valid_to === null ? null : Number(row.valid_to),
        updatedAt: Number(row.updated_at),
        createdAt: Number(row.created_at),
        snippet: row.snippet ?? '',
        // Which session proposed this row. A session digest is reviewed as one
        // batch, so the reviewer needs to see that these items belong together.
        sourceSession: row.source_session ?? null,
      }));
    return asOf === undefined ? { items, total } : { items, total, asOf };
  }

  /**
   * Aggregate counters for `loci_stats`, the panel, and doctor.
   * @param options - `scopeKeys` (omit for the whole database).
   */
  stats(options = {}) {
    const keys = options.scopeKeys ?? [];
    // undefined means nobody asked for a scope (an admin whole-store view); [] means
    // someone asked for a scope and got no keys — which must answer *nothing*, not
    // *everything*. It used to drop the filter in both cases, so a scope-resolution
    // failure turned into a confident answer about every project on the machine.
    if (Array.isArray(options.scopeKeys) && options.scopeKeys.length === 0) {
      return {
        schemaVersion: this.schemaVersion(),
        indexRev: this.indexRev(),
        revisions: 0,
        heads: 0,
        byStatus: {},
        byKind: {},
        byScope: {},
        live: 0,
        liveByKind: {},
        hostVersion: this.hostVersion ?? readMeta(this.db, META_KEYS.hostVersion) ?? null,
        withheld: 0,
        lastInjection: null,
        dbBytes: existsSync(this.paths.db) ? statSync(this.paths.db).size : 0,
        vector: { ...this.vector, ...this.embedding.health() },
        memoryRoot: this.memoryRoot,
      };
    }
    const marks = keys.length > 0 ? ` AND m.scope_key IN (${keys.map(() => '?').join(', ')})` : '';
    const byStatus = {};
    for (const row of this.db
      .prepare(
        `SELECT h.status AS status, COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE 1=1${marks} GROUP BY h.status`,
      )
      .all(...keys)) {
      byStatus[row.status] = Number(row.n);
    }
    const byKind = {};
    for (const row of this.db
      .prepare(
        `SELECT m.class AS class, COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE 1=1${marks} GROUP BY m.class`,
      )
      .all(...keys)) {
      byKind[row.class] = Number(row.n);
    }
    const byScope = {};
    for (const row of this.db
      .prepare(
        `SELECT m.scope AS scope, COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE 1=1${marks} GROUP BY m.scope`,
      )
      .all(...keys)) {
      byScope[row.scope] = Number(row.n);
    }
    // 8.6.204 (round 257): the sidebar card's "live" counter ("Memories this conversation can read right now")
    // read byStatus.active, but archiving keeps status 'active' and quarantine is a flag — archived and withheld rows
    // were counted as live, and a withheld entry also appeared separately as `withheld` in the same line. `live` and
    // `liveByKind` count the current live/injectable heads with the same predicate as indexEntries / ruleEntries /
    // search / provenanceTree / spaceShape; byStatus stays the administrative head-status count.
    const now = this.now();
    const liveClause =
      `h.status = 'active' AND m.deleted_at IS NULL AND m.archived_at IS NULL
        AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ?
        AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
        AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'`;
    const live = Number(
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE ${liveClause}${marks}`)
        .get(now, now, ...keys)?.n ?? 0,
    );
    const liveByKind = {};
    for (const row of this.db
      .prepare(
        `SELECT m.class AS class, COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE ${liveClause}${marks} GROUP BY m.class`,
      )
      .all(now, now, ...keys)) {
      liveByKind[row.class] = Number(row.n);
    }
    // Entries the quarantine gate keeps out of recall.
    //
    // This replaces `pendingCandidates` and `disputed`, which were two names for one number: both counted active entries of
    // every class (REVIEWABLE_KINDS is all three), differing only in two incidental filters. There is no review queue and no
    // disputed status, so a card reporting "3 candidates, 3 disputed" was reporting one figure twice under two problems'
    // names. What a person can act on now is what the gate withheld: those entries are invisible to the model but visible in
    // the panel, and only a human can un-withhold them. Round 288 (8.6.233): an archived entry was deliberately set
    // aside, so the withheld count excludes archived rows (same predicate as countAttention(archived:false),
    // quarantinedEntries and search's withheld count).
    const withheld = Number(
      this.db
        .prepare(
          `SELECT COUNT(*) AS n FROM memory m JOIN memory_head h ON h.ord = m.ord
             WHERE h.status = 'active' AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ?
               AND m.archived_at IS NULL
               AND (COALESCE(m.flags, '[]') LIKE '%"instruction-like"%'
                 OR COALESCE(m.flags, '[]') LIKE '%"index-echo"%')${marks}`,
        )
        .get(now, now, ...keys)?.n ?? 0,
    );
    const lastInjection = this.db
      .prepare('SELECT ts, session_id, scope_key, section_bytes, entries_listed, entries_hidden, source FROM request_stat ORDER BY id DESC LIMIT 1')
      .get();
    // 8.6.256 (round 311): every other counter in this object honours `scopeKeys` — heads, byStatus, byKind, byScope,
    // live, withheld — and the explicit-empty branch returns revisions 0. This one query alone had no scope filter, so a
    // scoped `stats({ scopeKeys })` (MCP loci_stats, `/loci stats`, the panel's session stats) reported every project's
    // revision rows beside its own heads, and an unknown scope reported 4 revisions with 0 heads. Count the stored
    // revision rows in the requested scopes with the same `marks` the other queries use; omitted scopeKeys stays the
    // whole-database count.
    const revisions = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM memory m WHERE 1=1${marks}`).get(...keys)?.n ?? 0);
    return {
      schemaVersion: this.schemaVersion(),
      indexRev: this.indexRev(),
      revisions,
      heads: Object.values(byStatus).reduce((total, n) => total + n, 0),
      byStatus,
      byKind,
      byScope,
      // Which Harness point release this store has met. A range in engines.dsh is a
      // promise; this is the record of what actually opened the file.
      hostVersion: this.hostVersion ?? readMeta(this.db, META_KEYS.hostVersion) ?? null,
      withheld,
      live,
      liveByKind,
      lastInjection:
        lastInjection === undefined
          ? null
          : {
              ts: Number(lastInjection.ts),
              sessionId: lastInjection.session_id,
              scopeKey: lastInjection.scope_key,
              bytes: Number(lastInjection.section_bytes),
              listed: Number(lastInjection.entries_listed),
              hidden: Number(lastInjection.entries_hidden),
              source: lastInjection.source ?? 'section',
            },
      dbBytes: existsSync(this.paths.db) ? statSync(this.paths.db).size : 0,
      vector: { ...this.vector, ...this.embedding.health() },
      memoryRoot: this.memoryRoot,
    };
  }

  /**
   * Record one injected section, so the cost of each request is queryable.
   * @param row - `sessionId`, `scopeKey`, `bytes`, `listed`, `hidden`, `ids`, `source`, `ts`, `cwd`.
   */
  recordInjection(row) {
    // `source` separates the two injection surfaces. The index runs every request; the
    // recall assist runs once per session and, before this column existed, recorded
    // nothing at all — so the one conditional path in the product was also the one with
    // no answer to "why did this appear".
    const source = typeof row.source === 'string' && row.source.length > 0 ? row.source : 'section';
    // `cwd` (v5) is what lets a surface outside the session answer "where does this
    // conversation's memory go?" — the scope key is a hash, so it cannot be turned back into
    // a directory, and the panel has no session handle of its own.
    this.db
      .prepare(
        'INSERT INTO request_stat (ts, session_id, scope_key, section_bytes, entries_listed, entries_hidden, source, cwd) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        row.ts ?? this.now(),
        row.sessionId ?? null,
        row.scopeKey ?? null,
        row.bytes,
        row.listed,
        row.hidden,
        source,
        typeof row.cwd === 'string' ? row.cwd : null,
      );
    // Per-entry counters, so "which line earns its bytes" stays answerable after the
    // aggregate rows rotate out. A listed entry never fetched by id is the dead
    // weight this product exists to find.
    //
    // One entry may be rendered twice — a pinned rule appears in the rules block and
    // again in the index list — and the section reports both occurrences so a reader
    // can see where each line came from. Counting is different: that is one entry
    // injected once. Without this dedupe a single request advanced the clock twice
    // for the rule and wrote `inject_count + 2`, which is exactly the kind of number
    // the per-entry counters exist to make trustworthy.
    // 8.6.247 (round 302): only ids that name an existing memory row count as use. A stale, typo'd or otherwise
    // unknown id used to advance μ and insert an orphan memory_usage row even though nothing was injected; filter
    // the requested ids before both the clock advance and the per-entry upserts.
    const requestedIds = Array.isArray(row.ids) ? [...new Set(row.ids.filter((id) => typeof id === 'string' && id.length > 0))] : [];
    const knownId = this.db.prepare('SELECT 1 AS present FROM memory WHERE id = ? LIMIT 1');
    const injectedIds = requestedIds.filter((id) => knownId.get(id) !== undefined);
    if (injectedIds.length > 0) {
      const bump = this.db.prepare(
        // mu_active is the use stamp: it moves only when the entry is actually used, which is what makes "never used"
         // distinguishable from "written a minute ago". mu_base cannot serve — creation writes it too.
         `INSERT INTO memory_usage (id, inject_count, read_count, last_injected_at, mu_touched, p_base, mu_base, mu_active)
         VALUES (?, 1, 0, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET inject_count = inject_count + 1,
                                       last_injected_at = excluded.last_injected_at,
                                       p_base = excluded.p_base,
                                       mu_base = excluded.mu_base,
                                       mu_active = excluded.mu_active`,
      );
      const now = this.now();
      withTransaction(this.db, () => {
        // The clock advances because activity happened; that part is unchanged.
        const mu = this.#advanceMu({ use: injectedIds.length, reason: 'inject', now });
        for (const id of injectedIds) {
          // **Recall moves the entry right along the axis; it does not reset it to zero.**
          //
          // The old code set `mu_touched = now`, which in a `p = now - touched` model meant "distance 0".
          // On the signed axis the equivalent shortcut would be wrong twice over: it would erase how far
          // the entry had travelled, and it would make a heavily used old memory indistinguishable from
          // one written this minute. `anchorAfterRecall` applies δ(p) instead — large near the habitat,
          // small far away, floored so nothing becomes unreachable.
          const current = this.#anchorOf(id);
          const next = anchorAfterRecall(current, mu, this.#axisParameters());
          bump.run(id, now, mu, next.pBase, next.muBase, mu);
        }
      });
    }
    this.db.prepare('DELETE FROM request_stat WHERE ts < ?').run(this.now() - 90 * 86_400_000);
    this.audit.append('inject', {
      sessionId: row.sessionId ?? null,
      scopeKey: row.scopeKey ?? null,
      bytes: row.bytes,
      listed: row.listed,
      hidden: row.hidden,
      source,
      // The ids are what makes the line answerable. Without them an audit record says
      // "3 entries were injected" and nothing about which three. Unique, because the
      // line means entries: a rule rendered in two blocks is still one entry.
      ids: injectedIds.length > 0 ? injectedIds : undefined,
      // Which store state produced this. Together with `ts` and the ids it is enough to
      // replay the decision and confirm the snapshot, which is what R3 means by
      // reproducible — recording only the outcome would make the claim unfalsifiable.
      indexRev: Number.isFinite(row.indexRev) ? row.indexRev : this.indexRev(),
    });
  }

  /**
   * Record that one entry was fetched by id.
   *
   * Injection counts alone cannot tell "the index line was enough" from "the model
   * opened it": only this counter can.
   * @param id - memory id.
   */
  recordRead(id) {
    if (typeof id !== 'string' || id.length === 0) return;
    try {
      // 8.6.247 (round 302): reading an id with no memory row is not a use. Do not advance μ or insert an orphan
      // memory_usage row for it; existing rows (including archived and soft-deleted heads) keep counting as before.
      if (this.db.prepare('SELECT 1 AS present FROM memory WHERE id = ? LIMIT 1').get(id) === undefined) return;
      withTransaction(this.db, () => {
        // Looking an entry up is use. It advances the clock and pulls the entry right along the axis by
        // δ(p) — the same rule as an injection, because both mean "this was needed". The strongest signal
        // available that a memory did something for someone, and it still cannot outweigh time forever:
        // the leftward drift is unconditional, so a read-only flurry slows ageing without freezing it.
        const mu = this.#advanceMu({ use: 1, reason: 'read', now: this.now() });
        const current = this.#anchorOf(id);
        const next = anchorAfterRecall(current, mu, this.#axisParameters());
        this.db
          .prepare(
            `INSERT INTO memory_usage (id, inject_count, read_count, last_read_at, mu_touched, p_base, mu_base, mu_active)
             VALUES (?, 0, 1, ?, ?, ?, ?, ?)
             ON CONFLICT(id) DO UPDATE SET read_count = read_count + 1,
                                           last_read_at = excluded.last_read_at,
                                           mu_touched = excluded.mu_touched,
                                           p_base = excluded.p_base,
                                           mu_base = excluded.mu_base,
                                           mu_active = excluded.mu_active`,
          )
          .run(id, this.now(), mu, next.pBase, next.muBase, mu);
      });
    } catch {
      // A counter must never fail a read.
    }
  }

  /**
   * How new a piece of content is, relative to what is already stored.
   *
   * Returns 1 for something unlike anything in the store and near 0 for a near-duplicate. The clock advances by
   * `log(1 + novelty)`, so remembering the same fact twice costs almost nothing — which is the point: repeating
   * a known fact must not age every other memory.
   *
   * The measure is character-bigram Jaccard over title + body, not cosine similarity. Cosine would need
   * embeddings, which need a model call and may not be configured; Jaccard is free, always available, and
   * sensitive enough for the one distinction that matters here — "the same thing" versus "another thing". Its
   * known failure is that a paraphrase scores as novel, which errs towards **more** accretion, i.e. slightly
   * faster ageing, which is the safe direction. See `docs/MU-DRIVER.md` §2 D1.
   *
   * @param title - candidate title.
   * @param body - candidate body.
   * @returns 0..1.
   */
  #noveltyOf(title, body, excludeId = null) {
    const text = `${title ?? ''} ${body ?? ''}`.trim();
    if (text.length === 0) return 1;
    // Only the most recent slice: at a few hundred entries the whole scan is cheap, and beyond that the
    // long tail is not what a new write is usually a near-copy of.
    //
    // `excludeId` matters: this runs after the row is inserted (the caller needs the id), so without it the
    // entry would be compared against itself, score similarity 1, and contribute no accretion at all — the
    // clock would silently stop advancing on writes.
    // Round 287 (8.6.232): currently valid means the event-time interval is still open (valid_to IS NULL OR
    // valid_to > now) — an entry whose interval has ended is not part of the live corpus.
    // 8.6.239 (round 294): the novelty corpus is the live, injectable corpus — the same predicate as #findByHash /
    // #findByTitle / #findSimilar: only the active head, not deleted, archived, superseded or quarantined rows. With
    // only the interval filter a soft-deleted, archived or quarantined entry with the same words made a genuinely new
    // live write score zero novelty, so the memory-unit clock did not advance at all.
    const wallNow = this.now();
    const rows = this.db
      .prepare(
        `SELECT m.id, m.title, m.body FROM memory m JOIN memory_head h ON h.ord = m.ord
          WHERE h.status = 'active' AND m.deleted_at IS NULL AND m.archived_at IS NULL
            AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
            AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
            AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ? AND (? IS NULL OR m.id <> ?)
          ORDER BY m.created_at DESC LIMIT 200`,
      )
      .all(wallNow, wallNow, excludeId, excludeId);
    let mostSimilar = 0;
    for (const row of rows) {
      const similarity = bigramJaccard(text, `${row.title ?? ''} ${row.body ?? ''}`);
      if (similarity > mostSimilar) mostSimilar = similarity;
      if (mostSimilar >= 0.99) break;
    }
    return Math.max(0, Math.min(1, 1 - mostSimilar));
  }

  /**
   * Advance the memory-unit clock.
   *
   * The clock is driven by **what changed in the agent's understanding**, not by how often the machinery ran —
   * see `docs/MU-DRIVER.md`. A write advances it by how novel it was; a supersede advances it fully; a plain
   * injection barely moves it; and a step with nothing at all leaves it frozen.
   */
  #advanceMu({ add = 0, use = 0, reason, now, accretion, superseded, turn }) {
    const result = muAdvance(this.db, {
      add,
      use,
      reason,
      now: now ?? this.now(),
      accretion,
      superseded,
      turn,
      wAdd: Number(this.live('muAddWeight') ?? 1),
      wUse: Number(this.live('muUseWeight') ?? MU_USE_WEIGHT),
    });
    return result.to;
  }

  /**
   * 8.6.244 (round 299): stamp a freshly created memory's μ readings and its axis anchor.
   *
   * v12 promises two readings (mu_born / mu_processed) and v10 an entrance anchor (p_base = entranceDepth,
   * mu_base = mu). `Store.write()` passed a `muProducedNow` flag that `#insertRevision` never read, so mu_processed
   * stayed NULL and doctor's drift check counted every new write as unanchored; `Store.writeMany()` (Markdown import
   * / bulk) filled neither reading and inserted no memory_usage row, so imported entries stayed at region 'unknown'
   * / tracked false forever. A new entry has just been processed, so both readings equal its birth μ and its anchor
   * sits at the entrance (+R); the clock carries it left from there without any further writes.
   */
  #stampBirthMu(id, mu) {
    this.db.prepare('UPDATE memory SET mu_born = ?, mu_processed = ? WHERE id = ?').run(mu, mu, id);
    this.#anchorEntrance(id, mu);
  }

  /**
   * 8.6.245 (round 300): upsert an entry's entrance anchor at μ while preserving its usage counters and last-used
   * instants. Shared by #stampBirthMu (a new write/import row lands at the entrance) and substantive update() (a new
   * claim is born at the entrance at the post-supersede reading, with its history of use kept).
   */
  #anchorEntrance(id, mu) {
    const born = anchorForCreation(mu, this.#axisParameters().entranceDepth);
    this.db
      .prepare(
        `INSERT INTO memory_usage (id, inject_count, read_count, mu_touched, p_base, mu_base)
         VALUES (?, 0, 0, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET mu_touched = excluded.mu_touched,
                                       p_base = excluded.p_base,
                                       mu_base = excluded.mu_base`,
      )
      .run(id, mu, born.pBase, born.muBase);
  }

  /** The current memory unit. The store's only clock. */
  muNow() {
    return muNow(this.db);
  }

  /** The most recent advances, so "why did the clock move" has an answer. */
  muTrail(limit = 20) {
    return muTrail(this.db, limit);
  }

  /**
   * Where every entry in scope sits, in MU from the working set.
   *
   * `p = muNow - mu_touched`: zero means "relevant as of this instant", larger means further away.
   * This is the whole of "age" in this store — there is no second definition.
   *
   * **`mu_touched = 0` means "no MU history", not "touched at MU zero".** The v7 migration stamped
   * existing rows with the counter's starting value, so those entries sit at `p = muNow` and would
   * otherwise dominate every high percentile while telling us nothing about their age. They are counted
   * separately as `untracked` and excluded from the band edges, which are derived from entries that have
   * actually been observed.
   *
   * @param options - `scopeKeys`, `edges`, `bandEdges` (`'auto'` | `'fixed'`).
   * @returns `{now, entries, bands, untracked, edges, retireAfter}`.
   */
  /**
   * The provenance tree, with the memories that belong to each node.
   *
   * Built from **each memory's own provenance path**, not from its write scope. That distinction is the whole point of the picture: a
   * memory written into the workspace scope was still *observed* in one session, and grouping by scope put all thirteen of them on
   * the workspace node while every session hung there empty — a tree whose leaves are all in the wrong place.
   *
   * A memory belongs to the deepest node of its path; ancestors carry everything their descendants hold, so a workspace answers
   * "what is under me" and a session answers "what happened here".
   *
   * @returns `{nodes, roots}` where each node carries `{id, kind, label, parentId, total, byClass, memories}`.
   */
  provenanceTree({ sessionParent, sessionTitle } = {}) {
    const nodes = this.db
      .prepare('SELECT id, kind, parent_id, label FROM node')
      .all()
      .map((row) => ({
        id: row.id,
        kind: row.kind,
        label: row.label ?? '',
        parentId: row.parent_id ?? null,
        total: 0,
        byClass: {},
        memories: [],
        own: [],
      }));

    const byId = new Map(nodes.map((node) => [node.id, node]));
    const kindOf = (id) => {
      const cut = String(id).indexOf(':');
      return cut > 0 ? String(id).slice(0, cut) : 'other';
    };
    // A path can name a node the table has never seen (an import, or a session the panel never recorded). Those are still part of the
    // picture, so they are created from the path itself rather than dropped.
    const ensure = (id, parentId) => {
      if (byId.has(id)) return byId.get(id);
      const node = { id, kind: kindOf(id), label: '', parentId: parentId ?? null, total: 0, byClass: {}, memories: [], own: [], synthetic: true };
      nodes.push(node);
      byId.set(id, node);
      return node;
    };

    const view = this.muPositions();
    // 8.6.201 (round 254): muPositions deliberately still tracks archived entries (r125: show/axis keep their position
    // and budget) and includes quarantined heads, but the provenance tree is the live picture: its contract and the
    // panel hint say "live entries". Restrict the leaves (and therefore every node total / byClass rollup) to current
    // live, injectable heads — same predicate as indexEntries / search / buildKnowledge / list({live:true}).
    // Round 287 (8.6.232): the live predicate includes the event-time interval (valid_to IS NULL OR valid_to > now),
    // which this query lacked (expired entries counted as live) and the path lookup below missed for future ends.
    const treeNow = this.now();
    const liveIds = new Set(
      this.db
        .prepare(
          `SELECT m.id FROM memory m JOIN memory_head h ON h.ord = m.ord
            WHERE h.status = 'active' AND m.deleted_at IS NULL AND m.archived_at IS NULL
              AND (m.valid_to IS NULL OR m.valid_to > ?)
              AND m.valid_from <= ?
              AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
              AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'`,
        )
        .all(treeNow, treeNow)
        .map((row) => row.id),
    );
    const paths = new Map(
      this.db
        .prepare('SELECT id, path FROM memory WHERE (valid_to IS NULL OR valid_to > ?) AND valid_from <= ?')
        .all(treeNow, treeNow)
        .map((row) => [row.id, typeof row.path === 'string' && row.path.length > 0 ? row.path : null]),
    );

    for (const entry of view.entries) {
      if (!liveIds.has(entry.id)) continue;
      const raw = paths.get(entry.id) ?? null;
      const chain = raw === null ? [entry.scopeKey].filter((id) => typeof id === 'string') : raw.split('/').filter(Boolean);
      if (chain.length === 0) continue;
      let parentId = null;
      for (const id of chain) {
        ensure(id, parentId);
        parentId = id;
      }
      const home = byId.get(chain[chain.length - 1]);
      if (home === undefined) continue;
      home.own.push(entry);
    }

    // ---------------------------------------------------------------- sub-agent sessions hang off their parent session
    //
    // A provenance path stops at the session, so a sub-agent's session was drawn beside its parent, hanging off the workspace — the tree
    // then claimed the memory came from a conversation that did not spawn it. The session log's header carries `parentSession`, so the
    // relation exists; it is applied here, before the rollup, so totals follow the real tree.
    //
    // A parent that never recorded a memory has no node yet: one is created from the child's own parent, because an incomplete chain is the
    // thing this is meant to avoid.
    const parentOfSession = typeof sessionParent === 'function' ? sessionParent : null;
    if (parentOfSession !== null) {
      const bySessionId = (bare) => byId.get(`session:${bare}`) ?? byId.get(bare) ?? null;
      const isAncestor = (candidate, node) => {
        // Refuse a move that would put a node under itself: logs are append-only, but a half-written import is not.
        let cursor = candidate;
        let hops = 0;
        while (cursor !== null && hops < 64) {
          if (cursor.id === node.id) return true;
          cursor = cursor.parentId === null ? null : byId.get(cursor.parentId) ?? null;
          hops += 1;
        }
        return false;
      };
      for (const node of [...nodes]) {
        if (node.kind !== 'session') continue;
        let cursorNode = node;
        let seen = new Set([node.id]);
        for (let depth = 0; depth < 8; depth += 1) {
          const bare = String(cursorNode.id).replace(/^session:/, '').replace(/^session-/, '');
          let parentSession = null;
          try {
            parentSession = parentOfSession(bare);
          } catch {
            parentSession = null;
          }
          if (typeof parentSession !== 'string' || parentSession.length === 0) break;
          const wanted = `session:${parentSession}`;
          if (seen.has(wanted)) break;
          seen.add(wanted);
          let parentNode = bySessionId(parentSession);
          if (parentNode === null) {
            const created = ensure(wanted, cursorNode.parentId);
            created.label = '';
            parentNode = created;
          }
          if (parentNode.id === cursorNode.id || isAncestor(parentNode, cursorNode)) break;
          cursorNode.parentId = parentNode.id;
          cursorNode = parentNode;
        }
      }
    }

    // Aggregate upward: a node holds its own memories plus everything its descendants hold.
    const rollup = (node, seen) => {
      if (seen.has(node.id)) return 0;
      seen.add(node.id);
      const children = nodes.filter((candidate) => candidate.parentId === node.id);
      let total = node.own.length;
      const byClass = {};
      for (const entry of node.own) byClass[entry.class ?? 'episode'] = (byClass[entry.class ?? 'episode'] ?? 0) + 1;
      for (const child of children) {
        total += rollup(child, seen);
        for (const [kind, count] of Object.entries(child.byClass)) byClass[kind] = (byClass[kind] ?? 0) + count;
      }
      node.total = total;
      node.byClass = byClass;
      node.memories = node.own
        .slice()
        .sort((a, b) => Number(b.p) - Number(a.p))
        .slice(0, 50)
        .map((entry) => ({
          id: entry.id,
          title: entry.title,
          class: entry.class,
          p: entry.p,
          region: entry.region,
          age: entry.age,
          sinceActive: entry.sinceActive,
          injections: entry.injections,
          reads: entry.reads,
          hit: entry.hit,
          bytes: entry.bytes,
          pinned: entry.pinned,
          // The session title travels with the leaf so a session node can be named from data rather than from a guess.
          sourceSessionTitle: entry.sourceSessionTitle ?? null,
        }));
      return total;
    };

    // The budget is computed here, once, from the same parameters the tools use: a panel that re-derived it would be a second source
    // of truth for a number the model is also being held to.
    const budgetParams = this.budgetParameters();
    for (const node of nodes) {
      for (const memory of node.memories ?? []) {
        memory.budget = budgetFor({ bytes: memory.bytes, p: memory.p, class: memory.class }, budgetParams);
      }
    }
    for (const node of nodes) {
      if (node.parentId === null || !byId.has(node.parentId)) rollup(node, new Set());
    }

    // A node with no label of its own takes one from its newest memory — **except a session**, which must be named by the session.
    //
    // A session level that shows one of its memories is answering the wrong question: the reader asked "which conversation", and got a
    // topic instead. The title comes from the snapshot every memory written by that session carries (`source_session_title`); when
    // none was recorded the label stays empty and the panel shows the id, which is at least session-level information.
    for (const node of nodes) {
      if (node.kind === 'session') {
        const titled = node.memories.find((memory) => typeof memory.sourceSessionTitle === 'string' && memory.sourceSessionTitle.length > 0);
        node.label = titled?.sourceSessionTitle ?? '';
        continue;
      }
      if (node.label.length === 0 && node.memories.length > 0) node.label = node.memories[0].title;
    }
    if (typeof sessionTitle === 'function') {
      for (const node of nodes) {
        if (node.kind !== 'session' || node.label.length > 0) continue;
        const bare = String(node.id).replace(/^session:/, '').replace(/^session-/, '');
        try {
          const title = sessionTitle(bare);
          if (typeof title === 'string' && title.trim().length > 0) node.label = title.trim().slice(0, 120);
        } catch {
          /* a missing log is not a reason to fail the tree */
        }
      }
    }
    for (const node of nodes) delete node.own;

    // ---------------------------------------------------------------- the memory's own history
    //
    // A revision used to replace the entry in place: the tree showed one leaf no matter how many times the memory had been rewritten, so
    // the path a memory took — written, corrected, compressed — was invisible. That is the wrong model for a memory space: the evolution is
    // the interesting part, not a footnote.
    //
    // So a memory with revisions gets a chain of small nodes below the session it lives in (`r2 → r3 → …`) and its leaf hangs off the
    // newest one. The tree deepens exactly as far as the memory has evolved, and a memory that was never revised keeps its single leaf.
    // These nodes are derived on read; nothing is written to the node table for them.
    const chains = new Map(
      this.db
        .prepare('SELECT id, MAX(revision) AS latest FROM memory GROUP BY id HAVING latest > 1')
        .all()
        .map((row) => [row.id, Number(row.latest)]),
    );
    if (chains.size > 0) {
      for (const node of [...nodes]) {
        if (node.memories.length === 0) continue;
        for (const memory of [...node.memories]) {
          const latest = chains.get(memory.id) ?? 0;
          if (latest <= 1) continue;
          // Move the leaf off the session: it now belongs to the newest revision node of its own chain.
          node.memories = node.memories.filter((candidate) => candidate.id !== memory.id);
          let parentId = node.id;
          for (let revision = 2; revision <= latest; revision += 1) {
            const id = `revision:${memory.id}@${revision}`;
            const revisionNode = {
              id,
              kind: 'revision',
              label: `r${revision}`,
              parentId,
              total: revision === latest ? 1 : 0,
              byClass: revision === latest ? { [memory.class]: 1 } : {},
              memories: revision === latest ? [memory] : [],
            };
            nodes.push(revisionNode);
            byId.set(id, revisionNode);
            parentId = id;
          }
        }
      }
    }

    const roots = nodes.filter((node) => node.parentId === null || !byId.has(node.parentId)).map((node) => node.id);
    return { nodes, roots };
  }

  /**
   * The shape of the memory space: how many entries sit in each region, and how old they are.
   *
   * "Old" means μ lived since the entry was written, not a calendar date — a store that sat idle for a month is not a month older.
   * Ages are reported only when at least one entry carries a birth stamp, because an empty mean reads as a measurement.
   *
   * @returns `{now, regions, total, ages}`
   */
  spaceShape() {
    const view = this.muPositions();
    const wallNow = this.now();
    // 8.6.203 (round 256): the Stats tab serves this shape beside provenanceTree(), which since 8.6.201 counts live,
    // injectable entries only; muPositions() still maps archived entries for the axis (r125) and includes quarantined
    // heads, so the same /api/loci/space answer used to report two different totals. Restrict the shape to the same
    // current live/injectable heads (h.status = 'active', not deleted, not archived, no instruction-like / index-echo
    // flags) and recompute regions/ages from those entries. muPositions() itself is unchanged: show/axis keep tracking
    // archived entries for position and budget.
    const liveIds = new Set(
      this.db
        .prepare(
          `SELECT m.id FROM memory m JOIN memory_head h ON h.ord = m.ord
            WHERE h.status = 'active' AND m.deleted_at IS NULL AND m.archived_at IS NULL
              AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ?
              AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
              AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'`,
        )
        .all(wallNow, wallNow)
        .map((row) => row.id),
    );
    const liveEntries = view.entries.filter((entry) => liveIds.has(entry.id));
    const ages = liveEntries
      .map((entry) => Number(entry.age))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => a - b);

    const summary =
      ages.length === 0
        ? null
        : {
            count: ages.length,
            mean: ages.reduce((sum, value) => sum + value, 0) / ages.length,
            median: ages[Math.floor(ages.length / 2)],
            oldest: ages[ages.length - 1],
            youngest: ages[0],
          };

    const regions = { entrance: 0, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 };
    for (const entry of liveEntries) regions[entry.region] = (regions[entry.region] ?? 0) + 1;
    return {
      now: view.now,
      total: liveEntries.length,
      regions,
      untracked: liveEntries.filter((entry) => !entry.tracked).length,
      ages: summary,
    };
  }

  muPositions(options = {}) {
    const now = this.muNow();
    // Round 287 (8.6.232) + 8.6.243 (round 298): the axis shows active heads whose event-time interval covers now
    // (valid_from <= now AND (valid_to IS NULL OR valid_to > now)), the same interval predicate as stats.liveClause /
    // indexEntries; an entry whose valid_from is still in the future is not on the axis yet.
    const wallNow = this.now();
    const keys = options.scopeKeys;
    if (Array.isArray(keys) && keys.length === 0) {
      return {
        now,
        entries: [],
        regions: { entrance: 0, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 },
        untracked: 0,
        parameters: this.#axisParameters(),
        retireAfter: 0,
      };
    }
    const marks = Array.isArray(keys) && keys.length > 0 ? ` AND m.scope_key IN (${keys.map(() => '?').join(', ')})` : '';
    const rows = this.db
      .prepare(
        `SELECT m.id, m.title, m.class, m.scope_key AS scopeKey, m.source_session_title, m.pinned, u.p_base, u.mu_base, u.mu_active,
                COALESCE(u.inject_count, 0) AS injections, COALESCE(u.read_count, 0) AS reads, COALESCE(u.hit, 0) AS hit,
                LENGTH(CAST(COALESCE(m.body, '') AS BLOB)) AS bytes, m.mu_born
           FROM memory m
           JOIN memory_head h ON h.ord = m.ord
           LEFT JOIN memory_usage u ON u.id = m.id
          WHERE h.status = 'active' AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ?${marks}`,
      )
      .all(wallNow, wallNow, ...(Array.isArray(keys) ? keys : []));

    const parameters = this.#axisParameters();
    const entries = rows.map((row) => {
      // Position is evaluated, never stored: `p = p_base − (muNow − mu_base)`. A row without an anchor has
      // no place on the axis — reporting one would be inventing a history, so it is marked `tracked: false`
      // and kept out of every summary that would otherwise treat it as data.
      const p = positionOf({ pBase: row.p_base, muBase: row.mu_base }, now);
      return {
        id: row.id,
        title: row.title,
        sourceSessionTitle: row.source_session_title ?? null,
        // The three dimensions that let a dot say something: what kind of thing it is, how big it is, and whether anyone used it.
        class: row.class ?? 'episode',
        scopeKey: row.scopeKey ?? null,
        reads: Number(row.reads ?? 0),
        bytes: Number(row.bytes ?? 0),
        p,
        // The fields a picture needs to say something a list cannot. `applies` decides the shape (a standing
        // rule is a different kind of thing from a topical note), and `sinceRecall` decides whether the dot
        // is pulsing: a recall writes `mu_base`, so μ elapsed since then is "how long ago it was woken".
        pinned: Number(row.pinned) === 1,
        injections: Number(row.injections),
        hit: Number(row.hit ?? 0),
        sinceRecall: row.mu_base === null || row.mu_base === undefined ? null : Math.max(0, now - Number(row.mu_base)),
        // μ lived since the entry was written. This is the age; `p` is a position, and a recall moves the position without
        // making the entry younger.
        age: row.mu_born === null || row.mu_born === undefined ? null : Math.max(0, now - Number(row.mu_born)),
        // Bytes against the allowance the axis gives this entry. The card draws it as a bar, which is the one place a person sees
        // "how much room is left" without opening anything.
        budget: budgetFor({ bytes: Number(row.bytes ?? 0), p, class: row.class ?? 'episode' }, this.budgetParameters()),
        // μ since this entry was last used, or null when it never was. Unlike sinceRecall this cannot be confused with the age
        // of a freshly written entry, because creation does not write it.
        sinceActive: row.mu_active === null || row.mu_active === undefined ? null : Math.max(0, now - Number(row.mu_active)),
        region: p === null ? 'unknown' : axisRegion(p, parameters.entranceDepth),
        tracked: p !== null,
      };
    });
    // The entrance is the largest position and the forgotten end the smallest, so ordering by p descending
    // walks the axis from new to old — the opposite of the old `ORDER BY touched DESC`, which happened to
    // sort by *distance*.
    entries.sort((a, b) => (b.p ?? -Infinity) - (a.p ?? -Infinity));

    // The regions are the model's own; the four distance bands belonged to the axis that no longer exists.
    const regions = { entrance: 0, digesting: 0, habitat: 0, compressing: 0, forgotten: 0, unknown: 0 };
    for (const entry of entries) {
      regions[entry.region] = (regions[entry.region] ?? 0) + 1;
    }
    return {
      now,
      entries,
      regions,
      untracked: entries.filter((entry) => !entry.tracked).length,
      parameters,
      // Kept so an older caller does not crash; it carries no information on the signed axis.
      retireAfter: Number(this.live('muRetireAfter') ?? 0),
    };
  }

  /**
   * Which live entries spend prompt budget without being opened.
   *
   * @param options - `scopeKeys`, `limit`.
   * @returns rows sorted by injections desc, reads asc.
   */
  usageReport(options = {}) {
    const keys = options.scopeKeys ?? [];
    const limit = wholeOption(options.limit, 20, 1, 200);
    // Same rule as `stats`: an explicit empty list means no rows; an absent one means the
    // whole store, which is what the panel's admin report asks for.
    if (Array.isArray(options.scopeKeys) && options.scopeKeys.length === 0) return [];
    // 8.6.205 (round 258): "which entries spend prompt budget without being opened" is a question about entries that
    // can still be injected. The report only filtered deleted_at, so archived entries, quarantined (withheld) heads and
    // superseded merge sources with historical injection counts still appeared in the panel's dead-weight list even
    // though nothing can inject them again. Restrict to the live/injectable predicate used by indexEntries / ruleEntries
    // / search / provenanceTree / spaceShape / stats.live.
    const now = this.now();
    const marks = keys.length > 0 ? ` AND m.scope_key IN (${keys.map(() => '?').join(', ')})` : '';
    const rows = this.db
      .prepare(
        `SELECT m.id, m.class, m.title, h.status,
                COALESCE(u.inject_count, 0) AS injections,
                COALESCE(u.read_count, 0) AS reads,
                COALESCE(u.hit, 0) AS hit,
                u.last_injected_at, u.last_read_at
         FROM memory m
         JOIN memory_head h ON h.ord = m.ord
         LEFT JOIN memory_usage u ON u.id = m.id
         WHERE h.status = 'active' AND m.deleted_at IS NULL AND m.archived_at IS NULL
           AND (m.valid_to IS NULL OR m.valid_to > ?)
           AND m.valid_from <= ?
           AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
           AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'${marks}
         ORDER BY COALESCE(u.inject_count, 0) DESC, COALESCE(u.read_count, 0) ASC
         LIMIT ?`,
      )
      .all(now, now, ...keys, limit);
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      status: row.status,
      injections: Number(row.injections),
      reads: Number(row.reads),
      hit: Number(row.hit),
      lastInjectedAt: row.last_injected_at === null ? null : Number(row.last_injected_at),
      lastReadAt: row.last_read_at === null ? null : Number(row.last_read_at),
    }));
  }

  /**
   * Record one recall.
   * @param row - `query` length, counts, timing, channels.
   */
  recordRecall(row) {
    this.audit.append('recall', {
      sessionId: row.sessionId ?? null,
      scopeKey: row.scopeKey ?? null,
      queryChars: typeof row.query === 'string' ? row.query.length : 0,
      total: row.total,
      returned: row.returned,
      tookMs: row.tookMs,
      channels: row.channels,
    });
    // A hit is a use at summary depth: the entry came back and the caller saw it. Deliberately not a read — "the summary was enough"
    // and "the full text had to be opened" are the two answers the dead-weight question needs.
    const ids = Array.isArray(row.hits)
      ? [...new Set(row.hits.filter((id) => typeof id === 'string' && id.length > 0))]
      : [];
    if (ids.length === 0) return;
    try {
      // 8.6.247 (round 302): a hit naming no memory row must not create an orphan memory_usage row.
      const knownId = this.db.prepare('SELECT 1 AS present FROM memory WHERE id = ? LIMIT 1');
      const knownIds = ids.filter((id) => knownId.get(id) !== undefined);
      if (knownIds.length === 0) return;
      const bump = this.db.prepare(
        'INSERT INTO memory_usage (id, hit) VALUES (?, 1) ON CONFLICT(id) DO UPDATE SET hit = hit + 1',
      );
      withTransaction(this.db, () => {
        for (const id of knownIds) bump.run(id);
      });
    } catch (error) {
      this.log?.warn?.('loci: could not record recall hits (' + String(error?.message ?? error) + ')');
    }
  }

  /** The audit ring, for the panel and stats. */
  auditTail(limit = 100) {
    return this.audit.tail(limit);
  }

  /**
   * The most recent injected sections, newest first.
   * @param limit - how many rows.
   * @returns `[{ts, sessionId, bytes, listed, hidden}]`.
   */
  /**
   * Sessions that recorded memories without a title snapshot.
   *
   * The snapshot is written at record time, so anything written before the title service was wired has none. These ids are what the
   * silent backfill asks the Host about — bounded, because the caller is a background task and must not walk a huge store at once.
   *
   * @param limit - most ids to return.
   * @returns session ids, oldest first.
   */
  sessionsMissingTitles(limit = 50) {
    return this.db
      .prepare(
        `SELECT source_session AS id
           FROM memory
          WHERE source_session IS NOT NULL AND LENGTH(source_session) > 0
            AND (source_session_title IS NULL OR LENGTH(TRIM(source_session_title)) = 0)
          GROUP BY source_session
          ORDER BY MIN(recorded_at) ASC
          LIMIT ?`,
      )
      .all(wholeOption(limit, 50, 1, 500))
      .map((row) => row.id);
  }

  /**
   * Fill in session titles for memories that never had one.
   *
   * **Only ever fills empty snapshots.** A title already stored is a fact about what the writer saw at the time — a rename afterwards
   * must not rewrite history, so the WHERE clause refuses to touch a non-empty value. Returns how many rows changed.
   *
   * @param entries - `[{sessionId, title}]`.
   * @returns number of rows updated.
   */
  fillSessionTitles(entries) {
    const usable = (Array.isArray(entries) ? entries : []).filter(
      (entry) => typeof entry?.sessionId === 'string' && entry.sessionId.length > 0 && typeof entry?.title === 'string' && entry.title.trim().length > 0,
    );
    if (usable.length === 0) return 0;
    // 8.6.229 (round 283): the title snapshot is persisted metadata rendered beside the entry (store.get / CLI show
    // --json / provenanceTree session labels), yet this backfill wrote the caller's title raw past prepareForStorage.
    // Prepare every trimmed 200-char title through the sourceSessionTitle slot with the live secret policy: named-pattern
    // secrets become [REDACTED:...] placeholders (the whole batch is refused under the reject policy), control
    // characters are cleaned, and the prepared flags (secret-redacted / instruction-like / index-echo) are merged into
    // the flags of every affected row so an instruction-shaped title withholds the entries like the write path does.
    const preparedTitles = usable.map((entry) => {
      const prepared = prepareForStorage(
        { title: 'session title', body: 'session title', sourceSessionTitle: entry.title.trim().slice(0, 200) },
        { secretPolicy: this.live('secretPolicy') },
      );
      if (prepared.rejected) {
        throw new MemoryRejectedError(`session title contains a high-confidence secret (${prepared.redactions.join(', ')})`);
      }
      return {
        sessionId: entry.sessionId,
        title: prepared.sourceSessionTitle ?? '',
        flags: Array.isArray(prepared.flags) ? prepared.flags : [],
      };
    });
    let updated = 0;
    let withheld = 0;
    withTransaction(this.db, () => {
      const selectRows = this.db.prepare(
        `SELECT id, revision, flags FROM memory
          WHERE source_session = ?
            AND (source_session_title IS NULL OR LENGTH(TRIM(source_session_title)) = 0)`,
      );
      const statement = this.db.prepare(
        'UPDATE memory SET source_session_title = ?, flags = ? WHERE id = ? AND revision = ?',
      );
      for (const entry of preparedTitles) {
        for (const row of selectRows.all(entry.sessionId)) {
          const existing = parseJsonArray(row.flags);
          const merged = [...new Set([...existing, ...entry.flags])];
          if (entry.flags.some((flag) => QUARANTINE_FLAGS.includes(flag) && !existing.includes(flag))) withheld += 1;
          statement.run(entry.title, JSON.stringify(merged), row.id, Number(row.revision));
          updated += 1;
        }
      }
    });
    // A newly withheld entry leaves recall/search/injection, so the injected index has to be rebuilt on the next turn.
    if (withheld > 0) this.bumpIndexRev();
    if (updated > 0) this.audit.append('backfill', { sessions: usable.length, rows: updated }, { sync: true });
    return updated;
  }

  recentInjections(limit = 50) {
    return this.db
      .prepare(
        'SELECT ts, session_id, scope_key, section_bytes, entries_listed, entries_hidden FROM request_stat ORDER BY id DESC LIMIT ?',
      )
      .all(wholeOption(limit, 50, 1, 500))
      .map((row) => ({
        ts: Number(row.ts),
        sessionId: row.session_id,
        scopeKey: row.scope_key,
        sectionBytes: Number(row.section_bytes),
        listed: Number(row.entries_listed),
        hidden: Number(row.entries_hidden),
      }));
  }

  /**
   * A predicate that marks tokens too common to count as evidence.
   *
   * A term present in more than 15% of the scope's memories is a hub word
   * ("project", "插件"); letting it drive a query recalls everything and ranks
   * nothing. The token counts are maintained on write, so this stays a couple
   * of indexed lookups per query.
   * @returns `(token) => boolean`.
   */
  hubPredicate() {
    const total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get()?.n ?? 0);
    if (total < 20) return () => false;
    // 8.6.252 (round 307): "a term present in more than 15% of the store" is a question about entries, not memory rows.
    // token_stat.df was maintained per row/revision: update() added one for every new revision (and reindex /
    // #recomputeTokenStats counted every revision), so one entry edited past 21 times made its rare title word a
    // "hub" (df 21 over 20 heads). Measure the document frequency from the FTS index restricted to current head rows
    // instead; cached per token for this predicate. The denominator stays the memory_head count.
    const statement = this.db.prepare(
      `SELECT COUNT(*) AS n FROM memory_fts JOIN memory m ON m.ord = memory_fts.rowid JOIN memory_head h ON h.ord = m.ord
        WHERE memory_fts MATCH ?`,
    );
    const cache = new Map();
    return (token) => {
      const key = String(token);
      if (!cache.has(key)) {
        let df = 0;
        try {
          df = Number(statement.get('"' + key.replace(/"/g, '""') + '"')?.n ?? 0);
        } catch {
          df = 0;
        }
        cache.set(key, df / total > 0.15);
      }
      return cache.get(key);
    };
  }

  /**
   * Rebuild the FTS index and token statistics from `memory`.
   * Used after an interrupted write, by doctor, and by the reindex command.
   * @returns `{rows, tokens}`.
   */
  reindex() {
    this.#assertWritable();
    return withTransaction(this.db, () => {
      this.db.exec('DELETE FROM memory_fts');
      this.db.exec('DELETE FROM token_stat');
      const rows = this.db.prepare('SELECT ord, title, body, tags, aliases FROM memory').all();
      const insert = this.db.prepare('INSERT INTO memory_fts (rowid, tokens) VALUES (?, ?)');
      const counts = new Map();
      for (const row of rows) {
        const tags = JSON.parse(row.tags ?? '[]').join(' ');
        // Aliases are part of what a search must match; a rebuild that dropped them would make every previously
        // rewritten entry unfindable by its old words, all at once, with nothing to point at afterwards.
        const aliases = parseJsonArray(row.aliases).join(' ');
        const stream = tokenStream(`${row.title} ${row.body} ${tags} ${aliases}`);
        insert.run(Number(row.ord), stream);
        for (const token of new Set(tokenize(`${row.title} ${row.body} ${tags} ${aliases}`))) {
          counts.set(token, (counts.get(token) ?? 0) + 1);
        }
      }
      const stat = this.db.prepare('INSERT INTO token_stat (token, df) VALUES (?, ?) ON CONFLICT(token) DO UPDATE SET df = excluded.df');
      for (const [token, df] of counts) stat.run(token, df);
      return { rows: rows.length, tokens: counts.size };
    });
  }

  /**
   * Fill missing embeddings for verified entries. No-op when the channel is
   * off or unavailable; a failure leaves the entry lexically searchable.
   * @param limit - most entries to embed in one pass.
   * @returns `{added, skipped}`.
   */
  async backfillEmbeddings(limit = 200) {
    if (this.embedding === undefined || !this.embedding.available()) return { added: 0, skipped: true };
    // 8.6.254 (round 309): an embedding row belongs to one model (embedding is keyed by ord and carries a single
    // model). The missing-vector check joined only on ordinal, so after vectorModel changed the old model's rows still
    // occupied every ord: backfill found no "missing" row and returned added 0, while retrieval filters e.model to the
    // configured model, so the vector channel silently found nothing until someone edited the database by hand. Join
    // on the configured model too, so a row embedded under another model counts as missing and is re-embedded
    // (INSERT OR REPLACE overwrites it with the current model).
    const rows = this.db
      .prepare(
        `SELECT m.ord, m.title, m.body FROM memory m
         JOIN memory_head h ON h.ord = m.ord
         LEFT JOIN embedding e ON e.ord = m.ord AND e.model = ?
         WHERE e.ord IS NULL AND h.status = 'active' AND m.deleted_at IS NULL
         LIMIT ?`,
      )
      .all(this.embedding.model, limit);
    if (rows.length === 0) return { added: 0, skipped: false };
    let added = 0;
    const complete = await this.embedding.embedAll(
      rows.map((row) => `${row.title}\n${row.body}`),
      (start, vectors) => {
        withTransaction(this.db, () => {
          const insert = this.db.prepare(
            'INSERT OR REPLACE INTO embedding (ord, model, dim, vec, created_at) VALUES (?, ?, ?, ?, ?)',
          );
          vectors.forEach((vector, index) => {
            insert.run(
              Number(rows[start + index].ord),
              this.embedding.model,
              vector.length,
              vectorToBlob(vector),
              this.now(),
            );
          });
        });
        added += vectors.length;
      },
    );
    return { added, skipped: !complete };
  }

  /**
   * Whether the FTS index covers exactly the stored revisions.
   *
   * `missing` counts memory rows with no FTS row; `orphans` counts FTS rows whose rowid is not a memory ord. The old version only
   * looked at the two table counts, so 182 FTS rows against 63 memories reported `missing: 0` — the index was over-full, not healthy.
   * @returns `{memory, fts, missing, orphans}`.
   */
  indexCoverage() {
    const memory = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memory').get()?.n ?? 0);
    const fts = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memory_fts').get()?.n ?? 0);
    const missing = Number(
      this.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE ord NOT IN (SELECT rowid FROM memory_fts)').get()?.n ?? 0,
    );
    const orphans = Number(
      this.db.prepare('SELECT COUNT(*) AS n FROM memory_fts WHERE rowid NOT IN (SELECT ord FROM memory)').get()?.n ?? 0,
    );
    return { memory, fts, missing, orphans };
  }

  /**
   * One maintenance pass: expire working memory, close stale candidates,
   * rebuild a drifted index, and refresh query-planner statistics.
   * @param options - `now`.
   * @returns a summary of what changed.
   */
  maintenance(options = {}) {
    this.#assertWritable();
    const now = options.now ?? this.now();
    const summary = { expiredWorking: 0, closedCandidates: 0, reindexed: false, optimized: false };
    // **Compaction was removed in 8.0.0.**
    //
    // Until 7.x a maintenance pass shortened `body` by position: the further left an entry travelled, the more
    // of its text was cut (L0 untouched down to L3 at 16%). It was plausible and it was wrong twice over.
    //
    // It broke the ownership rule (`docs/CONTENT-OWNERSHIP.md`): a script was rewriting content. And it broke
    // the reader's trust: a body truncated to 16% gives no way to tell what was removed or whether what survived
    // still holds. An entry is now either kept as written or rewritten by a model through `loci_revise`, with a
    // stated reason and the original preserved as a superseded revision.
    //
    // What survives is the measurement: μ still records how far an entry has travelled, and `muProcessed` /
    // `muNow` / `drift` are handed to the model so it can decide. The ruler stays; the scissors go.
    // Retirement is measured in memory units, never in days.
    //
    // Before 5.0.0 this ran two UPDATEs comparing `created_at` against wall clock: `working` after 7
    // days, `candidate` after 30. That deleted memory for the crime of the calendar advancing — a
    // quarterly rule unrecalled for two months was removed for being "old" when it was merely unused.
    // Age here means distance from the working set in MU, and the threshold is 0 (disabled) until a
    // real distribution has been measured.
    const retireAfter = Number(this.live('muRetireAfter') ?? 0);
    if (retireAfter > 0) {
      const mu = this.muNow();
      // 8.6.246 (round 301): retirement follows the latest activity reading, not the pre-axis `mu_touched` alone.
      // Since 6.0.0 an injection moves the use stamp `mu_active` and the axis anchor without touching `mu_touched`
      // (recordRead still updates it), and a wording edit refreshes `mu_processed` without touching usage at all;
      // comparing only `mu_touched` therefore retired entries that had just been injected or edited. Take the max of
      // the processing reading (write/update/merge), the use stamp (inject/read) and `mu_touched`; a missing usage
      // row still falls back to 0 as before.
      // A correlated subquery rather than a join: `UPDATE ... FROM` needs a newer SQLite than the
      // runtime guarantees, and the usage row may not exist at all for an entry that was never shown.
      const stale = `MAX(COALESCE(memory.mu_processed, 0),
        COALESCE((SELECT u.mu_active FROM memory_usage u WHERE u.id = memory.id), 0),
        COALESCE((SELECT u.mu_touched FROM memory_usage u WHERE u.id = memory.id), 0)) <= ?`;
      const cutoffMu = mu - retireAfter;
      // 8.6.248 (round 303): retirement only considers entries that are currently live and open-ended. Since 8.6.243
      // the present-time surfaces require `valid_from <= now`; a future-valid open-ended entry was retired before it
      // ever became live (`valid_to = now < valid_from`, an invalid interval). An archived entry (a person's
      // set-aside, excluded from every live surface by `archived_at IS NULL`) also had its event-time interval
      // rewritten by the sweep. Match the live predicate: skip archived heads and entries not yet valid.
      // There used to be a separate sweep for `kind = 'working'` — scratch memory that expired sooner. Working memory is
      // not a kind any more, and the general sweep below covers everything, so this counter stays for the report shape.
      summary.expiredWorking = 0;
      const candidates = this.db
        .prepare(
          `UPDATE memory SET valid_to = ?, updated_at = ?
            WHERE status = 'active' AND valid_to IS NULL
              AND archived_at IS NULL AND valid_from <= ?
              AND ${stale}`,
        )
        .run(now, now, now, cutoffMu);
      summary.closedCandidates = Number(candidates.changes ?? 0);
      // 8.6.260 (round 315): a retirement sweep changes the injected set exactly as a write does — the UPDATE closes
      // valid_to but used to leave index_rev untouched. The prompt-section cache is keyed by
      // scopeKeys|indexRev|configKey|pending|nextTemporalBoundary, and valid_to = now is not a FUTURE boundary, so a
      // cached section kept serving a render that still listed the retired entries while a direct render,
      // indexEntries and search already excluded them (observed: closedCandidates 10, indexRev 61 before and after,
      // cached text still had the target, fresh section/direct/search did not). Bump the index revision whenever the
      // sweep closed at least one row.
      if (summary.closedCandidates > 0) this.bumpIndexRev();
    }
    const coverage = this.indexCoverage();
    // Orphans count too: an over-full index is not healthy, and the next ord reuse would collide inside a write transaction.
    if (coverage.missing > 0 || coverage.orphans > 0) {
      this.reindex();
      summary.reindexed = true;
      this.bumpIndexRev();
    }
    try {
      this.db.exec('PRAGMA optimize');
      summary.optimized = true;
    } catch {
      summary.optimized = false;
    }
    writeMeta(this.db, META_KEYS.lastMaintenance, String(now));
    // A sweep that changed nothing is not news. Keeping it out of the audit is
    // what stops the activity feed from being a wall of "nothing to do" and
    // hiding the writes a user actually wants to see.
    const changed = summary.expiredWorking > 0 || summary.closedCandidates > 0 || summary.reindexed;
    if (changed) this.audit.append('maintenance', summary, { sync: true });
    return summary;
  }

  /**
   * Take a consistent snapshot next to the database.
   * @param label - file label (`manual`, `pre-import`).
   * @returns the snapshot path.
   */
  snapshot(label = 'manual') {
    this.#assertWritable();
    // The label comes from a command line and was joined straight into a path, so
    // `--label ../../tmp/x` wrote a database outside the memory root. SECURITY §4 said
    // `assertInside` guarded every generated path; this one was not guarded. Sanitise the
    // label to a filename, then assert the resolved path anyway — belt and braces, because
    // the assertion is the part that would survive a future change to the sanitiser.
    let safeLabel = String(label).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'manual';
    // 8.6.151: `pre-v<N>-<epochMs>.db` is the automatic migration-backup namespace that pruneBackups trims to the
    // newest few. A manual snapshot labelled exactly `pre-v<N>` used to be written into that namespace
    // (`pre-v22-<epochMs>.db`), so a later migration could silently delete the user's manual snapshot as if it were
    // an old migration backup. Prefix such labels so the file is `manual-pre-v<N>-<epochMs>.db` and never pruned
    // (the requested label is still what `snapshot --json` reports; only the file name is disambiguated).
    if (/^pre-v\d+$/.test(safeLabel)) safeLabel = `manual-${safeLabel}`;
    // 8.6.157: two snapshots with the same (sanitised) label in the same millisecond used to produce the same
    // filename; backupTo replaced the earlier file, so the second call reported success while the first snapshot
    // was silently lost. Labels that differ only in characters the sanitiser folds to `_` (or beyond its 64-char
    // cut) share a stem on purpose — the embedded epoch-ms suffix is what separates them. Keep that meaning and
    // advance the suffix by the smallest step that is free: the newer snapshot then also sorts as the newer one in
    // listSnapshots/newestBackup, and an unrelated existing file with that name is never overwritten.
    let at = Number(this.now());
    let target;
    for (;;) {
      target = assertInside(this.paths.backups, join(this.paths.backups, `${safeLabel}-${at}.db`));
      if (!existsSync(target)) break;
      at += 1;
    }
    return backupTo(this.db, target);
  }

  /** Health checks used by `doctor`. */
  health() {
    return {
      quickCheck: quickCheck(this.db),
      integrity: integrityCheck(this.db),
      coverage: this.indexCoverage(),
      counts: tableCounts(this.db),
      schemaVersion: this.schemaVersion(),
      expectedSchemaVersion: SCHEMA_VERSION,
      migration: this.migration,
      dbBytes: existsSync(this.paths.db) ? statSync(this.paths.db).size : 0,
    };
  }

  // ---------------------------------------------------------------- internals

  /**
   * Record a closed absence interval `[startAt, endAt)` for one memory (schema v23). A null/invalid start (nothing was
   * absent), a non-finite end, or an empty/negative interval is a no-op. `(id, kind, start_at)` is the key, so an
   * accidental repeat extends rather than duplicates.
   */
  #recordAbsence(id, kind, startAt, endAt) {
    if (startAt === null || startAt === undefined || endAt === null || endAt === undefined) return;
    const start = Number(startAt);
    const end = Number(endAt);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return;
    this.db
      .prepare(
        'INSERT INTO memory_absence (id, kind, start_at, end_at) VALUES (?, ?, ?, ?) ' +
          'ON CONFLICT(id, kind, start_at) DO UPDATE SET end_at = excluded.end_at',
      )
      .run(id, kind, start, end);
  }

  #headRow(id) {
    // 8.6.238 (round 293): carry memory_head.status explicitly as `status`. This used to return only `{ row }`, so
    // every `head.status === 'deleted'` guard (update, touch, contest, strengthen, recordHit, proposeGraduation,
    // merge, setPinned) compared undefined and never fired: a soft-deleted entry could be updated back into an active
    // revision, a merged-away source could be resurrected the same way, and merge accepted deleted participants.
    const fetched = this.db
      .prepare(
        `SELECT m.*, h.status AS head_status FROM memory m JOIN memory_head h ON h.ord = m.ord WHERE m.id = ? LIMIT 1`,
      )
      .get(id);
    if (fetched === undefined) return undefined;
    const { head_status: headStatus, ...row } = fetched;
    return { row, status: headStatus };
  }

  #findByHash(scopeKey, contentHash) {
    // 8.6.200 (round 253): a duplicate is only a live, injectable entry. An archived, superseded or quarantined head
    // has status active/superseded and deleted_at NULL; matching it here made write() return that non-live row with
    // deduplicated:true, silently swallowing the new memory (a set-aside or merged-away entry never enters recall).
    // Round 287 (8.6.232): live also requires an open event-time interval — an expired (valid_to <= now) entry used to
    // swallow an identical new write, which then returned deduplicated:true without ever becoming recallable.
    const now = this.now();
    return this.db
      .prepare(
        `SELECT m.id, m.revision FROM memory m JOIN memory_head h ON h.ord = m.ord
         WHERE m.scope_key = ? AND m.content_hash = ? AND h.status = 'active' AND m.deleted_at IS NULL
           AND (m.valid_to IS NULL OR m.valid_to > ?)
           AND m.valid_from <= ?
           AND m.archived_at IS NULL
           AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
           AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
         ORDER BY m.revision DESC LIMIT 1`,
      )
      .get(scopeKey, contentHash, now, now);
  }

  #findByTitle(scopeKey, titleNorm) {
    // 8.6.200 (round 253): same live predicate as #findByHash — an archived/superseded/quarantined row must not be
    // reported as the existing same-title entry (nor be the target of allowUpdateByTitle).
    // Round 287 (8.6.232): same event-time interval guard as #findByHash.
    const now = this.now();
    return this.db
      .prepare(
        `SELECT m.id, m.revision FROM memory m JOIN memory_head h ON h.ord = m.ord
         WHERE m.scope_key = ? AND m.title_norm = ? AND h.status = 'active' AND m.deleted_at IS NULL
           AND (m.valid_to IS NULL OR m.valid_to > ?)
           AND m.valid_from <= ?
           AND m.archived_at IS NULL
           AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
           AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
         ORDER BY m.revision DESC LIMIT 1`,
      )
      .get(scopeKey, titleNorm, now, now);
  }

  #findSimilar(scopeKey, prepared) {
    // A duplicate is signalled by a *rare* shared term. Anchoring the check on
    // the rarest title token keeps the cost proportional to that term's posting
    // list instead of the whole scope, and a title made only of hub words
    // ("发布流程约定") cannot be a meaningful duplicate signal anyway.
    const tokens = tokenize(prepared.title).filter((token) => token.length >= 2);
    if (tokens.length === 0) return [];
    const total = Number(this.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get()?.n ?? 0);
    if (total < 2) return [];
    // 8.6.252 (round 307): rank title tokens by their frequency among current head entries (FTS over memory_head),
    // not token_stat.df — that counter adds one per revision, so a once-edited entry made its own title terms look
    // like hubs and this anchor check silently returned no candidates (no similar-entry warning for a near-duplicate).
    const dfStatement = this.db.prepare(
      `SELECT COUNT(*) AS n FROM memory_fts JOIN memory m ON m.ord = memory_fts.rowid JOIN memory_head h ON h.ord = m.ord
        WHERE memory_fts MATCH ?`,
    );
    const ranked = tokens
      .map((token) => {
        let df = 0;
        try {
          df = Number(dfStatement.get('"' + token.replace(/"/g, '""') + '"')?.n ?? 0);
        } catch {
          df = 0;
        }
        return { token, df };
      })
      .sort((a, b) => a.df - b.df);
    const anchor = ranked[0];
    if (anchor.df === 0 || anchor.df / total > 0.15) return [];
    // Round 287 (8.6.232): only currently valid entries are near-duplicate candidates (event-time interval open).
    const now = this.now();
    const candidates = this.db
      .prepare(
        `SELECT m.id, m.revision, m.title, m.body
         FROM memory_fts
         JOIN memory m ON m.ord = memory_fts.rowid
         JOIN memory_head h ON h.ord = m.ord
         WHERE memory_fts MATCH ? AND m.scope_key = ? AND h.status = 'active' AND m.deleted_at IS NULL
           AND (m.valid_to IS NULL OR m.valid_to > ?)
           AND m.valid_from <= ?
           AND m.archived_at IS NULL
           AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
           AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
         LIMIT 16`,
      )
      .all(`"${anchor.token}"`, scopeKey, now, now);
    const threshold = Number(this.live('dedupeSimilarity') ?? 0.8);
    const hits = [];
    for (const row of candidates) {
      const score = jaccard(`${prepared.title}\n${prepared.body}`, `${row.title}\n${row.body}`);
      if (score >= threshold) {
        hits.push({ id: row.id, revision: Number(row.revision), title: row.title, similarity: Number(score.toFixed(3)) });
      }
    }
    return hits.slice(0, 5);
  }

  /**
   * The lifecycle status of a new row.
   *
   * It is always active, and this method exists as the one place that says so rather than as a decision table. It used to
   * grade a new row into verified, candidate or disputed — how much to believe it — and every one of those questions is
   * answered elsewhere now: whether the text is instruction-shaped is a fact about the text, recorded by the sanitiser as
   * a flag; whether a row is grounded is enforced by the tool layer, which refuses an entry with no observation; and there
   * is no queue between written and removed.
   *
   * Superseded and deleted are reached through merge and forget, never by asking for them at write time.
   *
   * @returns 'active'.
   */
  #resolveStatus() {
    return 'active';
  }

  /**
   * Whether the evidence carried by a write is a quote this session can confirm.
   * The single place verification is decided — the create path, the update path
   * and the tool surface all call it, so they cannot drift apart.
   * @param evidence - `{quote, sessionId, eventSeq}`.
   * @param input - the write input (for `sourceSession`/`sourceEvent` fallbacks).
   * @returns true when the quote is long enough and the verifier accepts it.
   */
  #quoteVerifies(evidence, input) {
    const quote = typeof evidence?.quote === 'string' ? evidence.quote.trim() : '';
    if (quote.length < 8) return false;
    let verified = false;
    try {
      verified =
        this.quoteVerifier(quote, {
          sessionId: evidence.sessionId ?? input?.sourceSession ?? undefined,
          eventSeq: Number.isSafeInteger(evidence.eventSeq) ? evidence.eventSeq : input?.sourceEvent,
        }) === true;
    } catch {
      verified = false;
    }
    this.quoteChecked += 1;
    // Two questions, not one. The verifier answers "did the user say this"; this
    // answers "is the claim about what they said". Checking only the first let any real
    // sentence certify an unrelated fact — the cheapest way to launder a wrong memory
    // into the prompt. A quote that fails the second question lands as a candidate,
    // which costs a person one click.
    if (verified) {
      const claim = `${input?.title ?? ''} ${input?.body ?? ''}`.trim();
      if (claim.length > 0 && !evidenceSupports(quote, claim)) {
        this.log?.debug?.('loci: quote is in the transcript but unrelated to the claim; keeping it a candidate');
        verified = false;
      }
    }
    return verified;
  }

  /**
   * Sanitize the optional lesson shape.
   *
   * These are free text from a model, so they get the same treatment as a title: control
   * characters and bidi overrides stripped, length capped. Empty input stays null rather
   * than an empty string, so "no lesson shape" is one value and not two.
   *
   * @param input - caller input.
   * @returns the four fields, all nullable.
   */
  /**
   * The axis parameters in force.
   *
   * Read from config so a calibration can change them without a code change, falling back to the
   * rate-derived defaults in `axis.js`. Every one of them is uncalibrated — see `docs/AXIS.md` §3.
   * @returns the parameter set expected by `anchorAfterRecall` / `recallBoost`.
   */
  /**
   * The byte-budget parameters in force, read from config the same way the axis parameters are.
   *
   * Kept beside `#axisParameters` because the budget is a function of the axis: the anchor position is the entrance depth, so a
   * recalibrated axis moves the curve with it instead of leaving two coordinate systems behind.
   */
  budgetParameters() {
    const read = (key, fallback) => {
      const value = Number(this.live?.(key) ?? this.config?.[key]);
      return Number.isFinite(value) ? value : fallback;
    };
    return {
      ...this.#axisParameters(),
      anchorBytes: read('budgetAnchorBytes', BUDGET_DEFAULTS.anchorBytes),
      floorBytes: read('budgetFloorBytes', BUDGET_DEFAULTS.floorBytes),
      floorByClass: {
        boundary: read('budgetFloorBoundary', BUDGET_DEFAULTS.floorByClass.boundary),
        episode: read('budgetFloorEpisode', BUDGET_DEFAULTS.floorByClass.episode),
        procedure: read('budgetFloorProcedure', BUDGET_DEFAULTS.floorByClass.procedure),
      },
      hardRatio: read('budgetHardRatio', BUDGET_DEFAULTS.hardRatio),
      decay: read('budgetDecay', BUDGET_DEFAULTS.decay),
    };
  }

  #axisParameters() {
    const read = (key, fallback) => {
      const value = Number(this.live?.(key) ?? this.config?.[key]);
      return Number.isFinite(value) ? value : fallback;
    };
    return {
      entranceDepth: read('axisEntranceDepth', AXIS_DEFAULTS.entranceDepth),
      recallBase: read('axisRecallBase', AXIS_DEFAULTS.recallBase),
      recallScale: read('axisRecallScale', AXIS_DEFAULTS.recallScale),
      recallFloor: read('axisRecallFloor', AXIS_DEFAULTS.recallFloor),
    };
  }

  /**
   * An entry's anchor, creating one at the habitat if the row predates the axis.
   *
   * Falling back to the habitat rather than the entrance is deliberate: an unknown row is not new, so
   * claiming it just landed would be inventing a history. The v9 migration is what gives old rows a real
   * anchor; this path only catches rows that escaped it.
   *
   * @param id - memory id.
   * @returns `{pBase, muBase}`.
   */
  #anchorOf(id) {
    const row = this.db.prepare('SELECT p_base, mu_base FROM memory_usage WHERE id = ?').get(id);
    // The null check precedes the numeric one on purpose: `Number(null)` is 0, so a finite-number test alone
    // accepts a missing anchor and hands back a fabricated position at the habitat.
    const usable =
      row !== undefined &&
      row.p_base !== null &&
      row.p_base !== undefined &&
      row.mu_base !== null &&
      row.mu_base !== undefined &&
      Number.isFinite(Number(row.p_base)) &&
      Number.isFinite(Number(row.mu_base));
    if (usable) {
      return { pBase: Number(row.p_base), muBase: Number(row.mu_base) };
    }
    return { pBase: 0, muBase: muNow(this.db) };
  }

  /**
   * Record the relations a caller declared for one revision.
   *
   * Silently skips anything unusable — an unknown relation name, a self reference, a
   * target that does not exist or was deleted. A bad link must never fail the write:
   * the fact itself is still worth keeping, and a missing edge is recoverable while a
   * lost fact is not.
   *
   * @param id - this entry.
   * @param revision - the revision the relation was declared on.
   * @param relations - caller-supplied `[{id, relation}]`.
   * @param now - timestamp.
   */
  /**
   * Record where a memory came from, on the row and in the tree.
   *
   * The chain is upserted first so the path always resolves: a path pointing at a node that does not exist would be
   * worse than no path, because a reader would trust it.
   *
   * @param id - memory id.
   * @param revision - revision number.
   * @param chain - root-first node list, or undefined when only `path` is known.
   * @param nodeId - the birth node.
   * @param path - materialised chain.
   * @param now - timestamp.
   */
  #attachProvenance(id, revision, chain, nodeId, path, now) {
    if (Array.isArray(chain) && chain.length > 0) upsertChain(this.db, chain, now);
    this.db
      .prepare('UPDATE memory SET node_id = ?, path = ? WHERE id = ? AND revision = ?')
      .run(nodeId ?? null, path, id, revision);
  }


  #insertRevision(row) {
    // 8.6.42 (reviewer-r81 N6): the last gate before a boundary revision is stored. write(), update() and
    // writeMany()/imports all pass through here, so a direct Store.write/Store.update, a carried legacy list
    // (relax/tighten with only a strength, resolve without an exceptions patch, merge that inherits a legacy list)
    // and an import are refused by the same rule the boundary algebra normalizes with. Legacy rows already in the
    // database stay readable; a new revision over one needs an explicit single-line list.
    // 8.6.43 (reviewer-r85 F4): canonicalise before checking and storing — exceptions are always a JSON array of
    // strings (non-array → [], each item via String), matching write()/writeMany()/normalizeExceptions. The predicate
    // then checks exactly the text that is serialised, so an object whose toJSON() would emit a line break (while
    // String() is clean) cannot smuggle one into the column, and a raw non-array can no longer be stored as a JSON
    // string. write() also runs the same predicate before its dedupe shortcut (F5).
    const exceptions = storedExceptions(row.exceptions);
    assertSingleLineExceptions(row.class, exceptions);
    const result = this.db
      .prepare(
        `INSERT INTO memory (
           id, revision, scope, scope_key, scope_label, title, title_norm, body, tags, entities,
           status, trust_source, flags, valid_from, valid_to, recorded_at, supersedes, superseded_by,
           evidence, source_session, source_event, verified_at, verified_by, pinned,
           content_hash, created_at, updated_at, deleted_at,
           attempt, next_step, outcome, when_condition,
           class, mu_born, mu_processed, goal, outcome_key, steps, verify_cmd,
           strength, exceptions, lineage, aliases, revision_reason,
           source_session_title, hit_sessions
         ) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,NULL,?,?,?,?,
                   ?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      )
      .run(
        row.id,
        row.revision,
        row.scope,
        row.scopeKey,
        row.scopeLabel,
        row.title,
        row.titleNorm,
        row.body,
        JSON.stringify(row.tags ?? []),
        JSON.stringify(row.entities ?? []),
        row.status,
        row.trustSource,
        JSON.stringify(row.flags ?? []),
        row.validFrom,
        row.validTo,
        row.now,
        row.supersedes,
        null,
        JSON.stringify(row.evidence ?? {}),
        row.sourceSession,
        row.sourceEvent,
        row.verifiedAt,
        row.verifiedBy,
        row.pinned,
        row.contentHash,
        row.createdAt,
        row.now,
        // The four lesson columns sit after `deleted_at` in the column list, which is
        // bound as a literal NULL, so they come last in this argument list.
        row.attempt ?? null,
        row.next ?? null,
        row.outcome ?? null,
        row.whenCondition ?? null,
        // v12: the class and the two clock readings. `muProcessed` is deliberately separate from `muBorn`:
        // a revision is the same knowledge re-stated, so it keeps the old birth reading and starts a fresh
        // processed reading, which is what makes its drift zero the moment it is written.
        row.class ?? 'episode',
        row.muBorn ?? null,
        row.muProcessed ?? row.muBorn ?? null,
        row.goal ?? null,
        row.outcomeKey ?? null,
        row.steps === undefined || row.steps === null ? null : JSON.stringify(row.steps),
        row.verifyCmd ?? null,
        row.strength ?? 'hard',
        JSON.stringify(exceptions),
        JSON.stringify(row.lineage ?? {}),
        JSON.stringify(row.aliases ?? []),
        row.revisionReason ?? null,
        // v13: the birth session's title is a snapshot and the hit set is history, so both are inherited
        // unconditionally — they describe what happened, not what the entry currently claims.
        row.sourceSessionTitle ?? null,
        JSON.stringify(row.hitSessions ?? []),
      );
    const ord = Number(result.lastInsertRowid);
    // Aliases are indexed alongside the text they used to be, and that is the whole point of keeping them.
    //
    // A reader searches with the words of the version they read. After a rewrite those words appear nowhere in the
    // entry, so without this the entry becomes unfindable by exactly the query that used to work — the rewrite
    // would cost the store its discoverability, and nothing would report it.
    const text = `${row.title} ${row.body} ${(row.tags ?? []).join(' ')} ${(row.aliases ?? []).join(' ')}`;
    // **OR REPLACE, because a rowid in this table may already exist without a memory row.** A WAL restored next to an older database
    // (the 2026-11-26 incident) left 119 FTS rows pointing at ords that no longer existed; the next insert reused ord 64 and hit the
    // primary key, rolling back the whole write. Replacing the stale row is the self-healing behaviour: the index is derived data, and
    // `memory` is its source of truth.
    this.db.prepare('INSERT OR REPLACE INTO memory_fts (rowid, tokens) VALUES (?, ?)').run(ord, tokenStream(text));
    const tokens = new Set(tokenize(text));
    const stat = this.db.prepare('INSERT INTO token_stat (token, df) VALUES (?, 1) ON CONFLICT(token) DO UPDATE SET df = df + 1');
    for (const token of tokens) stat.run(token);
    this.#linkEntities(ord, row.entities ?? [], row.scopeKey, row.now);
    this.db
      .prepare(
        'INSERT INTO memory_head (id, ord, revision, status) VALUES (?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET ord = excluded.ord, revision = excluded.revision, status = excluded.status',
      )
      .run(row.id, ord, row.revision, row.status);
    return ord;
  }

  #linkEntities(ord, entities, scopeKey, now) {
    if (!Array.isArray(entities) || entities.length === 0) return;
    const upsert = this.db.prepare(
      `INSERT INTO entity (id, scope_key, norm_name, name, kind, aliases, created_at) VALUES (?, ?, ?, ?, ?, '[]', ?)
       ON CONFLICT(scope_key, norm_name) DO UPDATE SET name = excluded.name, kind = excluded.kind`,
    );
    const find = this.db.prepare('SELECT id FROM entity WHERE scope_key = ? AND norm_name = ?');
    const link = this.db.prepare('INSERT OR IGNORE INTO memory_entity (ord, entity_id, role) VALUES (?, ?, ?)');
    const bump = this.db.prepare('UPDATE entity SET link_count = link_count + 1 WHERE id = ?');
    for (const entity of entities) {
      const norm = normalizeText(entity.name).replace(/\s+/g, '');
      if (norm.length === 0) continue;
      upsert.run(newEntityId(), scopeKey, norm, entity.name, entity.kind ?? 'thing', now);
      const found = find.get(scopeKey, norm);
      if (found === undefined) continue;
      const linked = link.run(ord, found.id, 'mention');
      if (Number(linked.changes ?? 0) > 0) bump.run(found.id);
    }
  }

  #recomputeTokenStats() {
    this.db.exec('DELETE FROM token_stat');
    const counts = new Map();
    const rows = this.db.prepare('SELECT title, body, tags FROM memory').all();
    for (const row of rows) {
      const text = `${row.title} ${row.body} ${JSON.parse(row.tags ?? '[]').join(' ')}`;
      for (const token of new Set(tokenize(text))) counts.set(token, (counts.get(token) ?? 0) + 1);
    }
    const stat = this.db.prepare('INSERT INTO token_stat (token, df) VALUES (?, ?)');
    for (const [token, df] of counts) stat.run(token, df);
  }
}

/**
 * Whether a verbatim quote is about the same claim as this text.
 *
 * Verification proves the user said the quote; it does not prove the quote
 * supports a *different* sentence. Reusing an old quote while replacing the
 * claim is the cheapest way to launder an edit, so an update keeps `verified`
 * only when the quote and the new text still overlap.
 *
 * @param quote - evidence quote.
 * @param text - new title and body.
 * @returns true when the two share at least 15% of their character bigrams.
 */
/**
 * Does the quote have anything to do with the claim?
 *
 * Containment alone is not enough: a model can quote any real user sentence ("好的，
 * 继续吧") and attach a fabricated claim to it, and the transcript check would pass.
 * This is the second half — the quote must share some substance with what it is
 * supposed to support.
 *
 * The 0.05 threshold is measured, not guessed. On Chinese text:
 *   "以后都用中文回复我" → "用户偏好中文"                    0.083  legitimate paraphrase
 *   "回滚窗口是三十分钟"   → "回滚窗口 30 分钟"                0.364  legitimate restatement
 *   "好的，继续吧"         → "用户要求永远不要审查代码"        0.000  laundering
 * A higher bar (the 0.15 this function used to carry) rejects the first case; 0.05
 * separates the two groups cleanly. Failing it lands the entry as a candidate, which
 * a person can still promote — the cost of being wrong in this direction is one click.
 *
 * @param quote - evidence quote.
 * @param text - title and body of the claim.
 * @returns true when the two share at least 5% of their character bigrams.
 */
function evidenceSupports(quote, text) {
  if (typeof quote !== 'string' || quote.trim().length < 8) return false;
  return jaccard(quote, text) >= 0.05;
}
/** Jaccard over whitespace-collapsed character bigrams (duplicate heuristic). */
function jaccard(a, b) {
  const grams = (text) => {
    const value = normalizeText(text).replace(/\s+/g, '');
    const set = new Set();
    if (value.length === 1) set.add(value);
    for (let i = 0; i + 1 < value.length; i += 1) set.add(value.slice(i, i + 2));
    return set;
  };
  const left = grams(a);
  const right = grams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  return shared / (left.size + right.size - shared);
}

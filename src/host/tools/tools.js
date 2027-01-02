/**
 * The five model-facing tools.
 *
 * Five is a budget, not an accident: every extra tool schema is permanent
 * prompt cost, and the measured memory plugins that shipped 17 or 22 tools paid
 * for it on every request. The set covers the whole loop — write, find, read,
 * forget, inspect — and the panel/MCP surfaces reuse the same store methods.
 * @module dsh-loci/tools
 */
import { readScopeKeys, resolveScopes, selectScope, effectiveWriteScope } from '../scope.js';
import { resolveChain, renderOrigin } from '../provenance.js';
import { search, attachPathLabels } from '../store/search.js';
import { indexTitle, renderSafe } from '../inject/sanitize.js';
import { MemoryNotFoundError, MemoryRejectedError, RevisionConflictError } from '../store/store.js';
import { formatDate } from '../inject/index-section.js';
import { runAnswerEval } from './answer-eval.js';
import { writeFeedback } from './write-feedback.js';
import { budgetFor, utf8Bytes } from '../budget.js';
import { parseAsOfInstant } from '../asof.js';
import { procedureBranchContext, formatProcedureBranchLines, readProcedureForest, branchContextFromForest, formatProcedureBranchHint, outlineFragment } from '../store/procedure-tree.js';

const KINDS = ['working', 'episodic', 'semantic', 'procedural', 'rule'];
const SCOPES = ['session', 'workspace', 'project', 'global'];
const OUTPUT_SCHEMA = { type: 'object' };
const DAY = 86_400_000;

/** A plain string argument. */
function str(args, key, options = {}) {
  const value = args?.[key];
  if (value === undefined || value === null) {
    if (options.required === true) throw new Error(`${key} is required`);
    return options.fallback;
  }
  if (typeof value !== 'string') throw new Error(`${key} must be a string`);
  const trimmed = options.trim === false ? value : value.trim();
  if (options.required === true && trimmed.length === 0) throw new Error(`${key} must not be empty`);
  if (options.maxChars !== undefined && trimmed.length > options.maxChars) {
    throw new Error(`${key} must be at most ${options.maxChars} characters`);
  }
  return trimmed;
}

/** An integer argument with bounds. */
function int(args, key, options = {}) {
  const value = args?.[key];
  if (value === undefined || value === null) return options.fallback;
  // 8.6.122: a number or a numeric string only. Number(true) === 1, Number([2]) === 2 and Number({}) === NaN went
  // through the old `typeof value === 'number' ? value : Number(value)` — `loci_recall limit: true` returned 1 hit,
  // `limit: [5]` returned 5, `loci_get revision: true` returned revision 1. Booleans / arrays / objects are refused as
  // "must be an integer" here for every host tool. Numeric strings (including a blank one, which becomes 0 and fails a
  // positive minimum exactly as before) stay accepted.
  const parsed = typeof value === 'number' ? value : typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isSafeInteger(parsed)) throw new Error(`${key} must be an integer`);
  if (options.min !== undefined && parsed < options.min) throw new Error(`${key} must be >= ${options.min}`);
  if (options.max !== undefined && parsed > options.max) throw new Error(`${key} must be <= ${options.max}`);
  return parsed;
}

/** A boolean argument. */
function bool(args, key, fallback) {
  const value = args?.[key];
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'boolean') throw new Error(`${key} must be a boolean`);
  return value;
}

/** One value from a fixed set. */
function oneOf(args, key, allowed, fallback) {
  const value = args?.[key];
  if (value === undefined || value === null) return fallback;
  if (!allowed.includes(value)) throw new Error(`${key} must be one of: ${allowed.join(', ')}`);
  return value;
}

/**
 * `asOf` — an ISO 8601 date or timestamp naming an instant, read by the one strict parser in `asof.js`: a bare date
 * is midnight UTC, a timestamp without a zone is UTC too, an impossible date (2026-02-30) or any non-ISO string is
 * refused rather than rolled over or ignored. Shared by `loci_recall`, `loci_get`, the MCP facade, the API routes
 * and the CLI so every door reads a clock the same way.
 */
function parseAsOf(args) {
  const raw = str(args, 'asOf', { fallback: undefined, maxChars: 40 });
  if (raw === undefined) return undefined;
  return parseAsOfInstant(raw);
}

/** An array of short strings. */
function strList(args, key, options = {}) {
  const value = args?.[key];
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error(`${key} must be an array of strings`);
  if (value.length > options.maxItems) throw new Error(`${key} must have at most ${options.maxItems} items`);
  return value.map((item) => {
    if (typeof item !== 'string') throw new Error(`${key} must be an array of strings`);
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > options.maxChars) {
      throw new Error(`${key} items must be 1..${options.maxChars} characters`);
    }
    return trimmed;
  });
}

/**
 * Resolve the session identity behind one tool call.
 * @param exec - tool execution context.
 * @returns `{sessionId, scopes, header}`.
 */
/**
 * Refuse an id-addressed operation that points outside this session's scopes.
 *
 * Reads were scoped everywhere except here: `loci_get` and `loci_forget` took an id and
 * used it, so a model that had seen an id from another project could read its body or
 * soft-delete it. SECURITY T5 says every read binds an explicit scope-key set; by id it
 * did not. The check runs after the lookup, so a miss and a foreign hit answer the same
 * way — the caller learns nothing about what exists elsewhere.
 *
 * @param store - open store.
 * @param id - the id the caller supplied.
 * @param scopeKeys - this session's explicit read set.
 * @param operation - name used in the error message.
 * @throws when the entry exists but is outside the scope set.
 */
function assertInScope(store, id, scopeKeys, operation) {
  const found = store.get(id);
  if (found?.entry === undefined) return;
  if (scopeKeys.includes(found.entry.scopeKey)) return;
  throw new Error(`${operation}: ${id} is not in this session's scope`);
}

function execContext(exec, deps) {
  const session = exec?.agent?.session;
  const sessionId = session?.id;
  const cwd = session?.header?.cwd;
  // A conversation reads what the sessions it spawned recorded; the resolver comes from the Host's session logs.
  const sessionIds = typeof deps?.sessionDescendants === 'function' ? deps.sessionDescendants(sessionId) : undefined;
  return {
    sessionId,
        // The Host title reads take the session object, not the id.
        session,
    cwd,
    scopes: resolveScopes({ sessionId, cwd, sessionIds }),
    header: session?.header,
    // The tool call that produced this write, plus the root of a nested run when the host reports one. `ToolExecutionInput`
    // declares `callId` and an optional `rootCallId`; when the host has not filled them (a call outside a model step) the
    // evidence simply carries no anchor, rather than a fabricated one.
    callId: typeof exec?.callId === 'string' && exec.callId.length > 0 ? exec.callId : undefined,
    rootCallId: typeof exec?.rootCallId === 'string' && exec.rootCallId.length > 0 ? exec.rootCallId : undefined,
    // The agent that is running, when the host has told us. It arrives asynchronously as
    // `agent-preset/selected`, so a write can genuinely happen before it is known — and a guessed agent would poison
    // the path that readers are supposed to trust without descending.
    agentPreset: session?.header?.agentPreset ?? session?.agentPreset ?? undefined,
  };
}

/**
 * Where a memory is being written from, in the shape the store expects.
 *
 * Only `loci_record` computes this. Every other write path — the panel, the CLI, importers — predates the tree, and
 * giving them a path would mean guessing the agent and the device for a memory that may have been born elsewhere. A
 * missing path is honest and readable; a wrong one is trusted and wrong.
 *
 * @param context - the execution context from `execContext`.
 * @returns `{path, nodeId, provenance}`.
 */
function writeProvenance(context, sessionTitle, deps) {
  const chain = resolveChain({
    sessionId: context.sessionId,
    sessionTitle,
    workspaceKey: context.scopes?.workspace,
    workspaceLabel: context.scopes?.labels?.workspace,
    agentPreset: context.agentPreset,
    // DeepSeek Harness and its version — the platform a memory was recorded on, as distinct from the preset that was
    // running under it. A defect that reproduces only on one version needs this to be findable later.
    agentVersion: deps?.hostVersion,
    // Ancestor sessions, outermost first: the stored path records the real chain instead of flattening to the workspace.
    parentSessions: typeof deps?.sessionAncestors === 'function' ? deps.sessionAncestors(context.sessionId) : undefined,
  });
  return { path: chain.path, nodeId: chain.nodeId, provenance: chain.chain };
}

/** Compact one entry for a tool result. */
function renderEntryLine(hit) {
  return `${hit.id} · ${formatDate(hit.validFrom)} · ${renderSafe(indexTitle(hit.title, 100))}`;
}
/**
 * 8.6.169 (round 218): a single-line label in the model-visible tool text stays on one line. renderSafe() strips
 * control characters and escapes markup but keeps newlines; a stored title, sourceRef, lesson field or procedure /
 * boundary field holding a newline used to split its label and could forge a following line in the result the model
 * reads. outlineFragment folds the value first (ANSI CSI removed, cleanText, whitespace to single spaces, trimmed) and
 * renderSafe runs last, so its escaping — including the zero-width guard inside `{{` — is never undone. Multi-line
 * body / evidence blocks are not folded here.
 */
function renderLine(value) {
  return renderSafe(outlineFragment(value));
}

/**
 * Build the tool definitions.
 * @param deps - `store`, `config` (reader), `log`, `capture`.
 * @returns the five definitions.
 */
export function createTools(deps) {
  const { store, config, log, capture, sessionTitle, afterWrite } = deps;

  /** Poke the title drain after a stored write. Never awaited, never throws: a title is a nicety. */
  const pokeTitleBackfill = () => {
    try {
      afterWrite?.();
    } catch {
      /* the write already succeeded */
    }
  };

  /**
   * The title of the session that recorded this memory, read from the Host.
   *
   * The model may also pass one, but it does not have to: the session id is known to the tool and the title is a property of that
   * session, so asking the model for it would be asking it to copy data the Host already owns — and forgetting was the norm (0 of 29
   * memories carried a title). An explicit argument still wins, because a caller may know better than the fold.
   */
  const titleOfSession = (context, explicit) => {
    if (typeof explicit === 'string' && explicit.trim().length > 0) return explicit.trim();
    try {
      return sessionTitle?.(context?.session) ?? undefined;
    } catch {
      return undefined;
    }
  };

  /**
   * The byte budget's parameters, read once per call so the three exits cannot disagree about them.
   * 8.6.84: one source — the store's own `budgetParameters()` (the same parameters `muPositions()` uses for every
   * card and axis budget). Tools no longer rebuild the object from a second copy of the config keys.
   */
  const budgetParameters = () => store.budgetParameters();

  /**
   * The single read entry point.
   *
   * Three classes are returned together and in a fixed order — procedures first, then boundaries, then episodes —
   * because that is the order of usability: a procedure lets you finish the job, a boundary stops you doing the wrong
   * job, an episode only helps you understand it. The caller is not asked which class it wants, because it would have
   * to know the answer already in order to ask.
   *
   * Every entry carries its clock reading: `muProcessed`, `muNow`, and the difference. μ is a ruler, not a
   * summons — the numbers let the caller judge how far an entry has travelled. Boundaries carry no band, because a
   * constraint does not become less true with age; it ends by being contested, not by being old.
   */
  const recall = {
    name: 'loci_recall',
    description:
      'Look up what is remembered before acting. Three groups, most usable first: procedures (steps that work), ' +
      'boundaries (constraints), episodes (what happened). Each entry carries muProcessed / muNow / drift; a large ' +
      'drift means nobody has needed it for a while, so check it with loci_get before relying on it. Omit query to ' +
      'list what needs attention. Narrow with scope, class or provenance (within / excluding, node ids in from: [brackets]) ' +
      'and call again rather than expecting one perfect query.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'What you are about to do, in ordinary words. Omit to list what needs attention.',
        },
        scope: { type: 'string', enum: SCOPES, description: 'Restrict to one scope. Omit to include session+workspace+project(+global).' },
        class: {
          type: 'string',
          enum: ['episode', 'boundary', 'procedure'],
          description: 'Restrict to one class. Omit to get all three, which is almost always what you want.',
        },
        within: { type: 'array', items: { type: 'string' }, description: 'Include only entries under these provenance node ids, copied whole from a from: line [session:…] or [workspace:…] (keep the kind: prefix); union; narrows current scope.' },
        excluding: { type: 'array', items: { type: 'string' }, description: 'Leave out entries under these provenance node ids copied whole from a from: line [brackets]; applied after within.' },
        limit: { type: 'integer', description: 'Per group, 1..20 (default 5).' },
        detail: { type: 'string', enum: ['snippet', 'full'], description: 'Body detail. Snippet by default; full when you are about to follow the steps.' },
          includeQuarantined: { type: 'boolean', description: 'Also return entries withheld as instruction-shaped.' },
        asOf: {
          type: 'string',
          description:
            'Read the store as it was believed at this instant: an ISO 8601 timestamp, e.g. 2026-11-20 or ' +
            '2026-11-20T08:00:00Z. Omit for now. This is a wall-clock question ("what did we think then"), which is the one ' +
            'thing the memory clock cannot answer.',
        },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderRecall(value) }],
    },
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const context = execContext(exec, deps);
      const query = str(args, 'query', { fallback: '', maxChars: 500 });
      const scopeKind = oneOf(args, 'scope', SCOPES, undefined);
      const onlyClass = oneOf(args, 'class', ['episode', 'boundary', 'procedure'], undefined);
      const limit = int(args, 'limit', { min: 1, max: 20, fallback: 5 });
      const detail = oneOf(args, 'detail', ['snippet', 'full'], 'snippet');
      const scopeKeys = readScopeKeys(context.scopes, { scope: scopeKind, includeGlobal: config('includeGlobal') });
      const asOf = parseAsOf(args);
      // 8.6.235 (round 290): the Store clock is the source of truth for "now" on every read surface. A Store built with
      // a `now` hook (tests, embedders, time travel) must not have recall evaluate expiry against the wall clock while
      // list / stats / indexEntries use the hook. A future `validTo` larger than this instant is still live.
      const wallNow = typeof store.now === 'function' ? store.now() : Date.now();

      // Query-level filters shared by every page this recall asks for.
      const request = {
        query,
        scopeKeys,
        asOf,
        // The provenance bounds. Naming a place in the tree is a stronger, more honest statement than a scope: "these
        // sessions, not that one" is something the reader actually knows, while a scope is something the machine
        // guessed from a directory.
        within: strList(args, 'within', { maxItems: 8, maxChars: 160 }),
        excluding: strList(args, 'excluding', { maxItems: 8, maxChars: 160 }),
        statuses: ['active'],
        // Recall fetches a wider page than it shows and records use/audit itself for the entries actually returned.
        deferUsage: true,
        limit: Math.min(50, limit * 4),
        detail,
        // Off by default. The count of what it withheld is reported either way, so the default is safe and still honest.
        includeQuarantined: bool(args, 'includeQuarantined', false),
        sessionId: context.sessionId,
        scopeKey: context.scopes.workspace,
        channel: store.embedding,
        now: wallNow,
      };
      // With no class named, each group is drawn from its own ranked page (8.6.12). One shared page used to let the
      // dominant class fill the whole fetch window (limit × 4, at most 50) and leave the other groups empty even though
      // they matched — the caller saw "9 matched, 1 shown" with only one section. Every class now gets the same fetch
      // window under identical filters; a named class still runs one class-scoped search, so its total stays class-scoped.
      const classPages =
        onlyClass === undefined
          ? await Promise.all(['procedure', 'boundary', 'episode'].map((cls) => search(store, { ...request, classes: [cls] })))
          : [await search(store, { ...request, classes: [onlyClass] })];

      const now = store.muNow();
      const groups = { procedure: [], boundary: [], episode: [] };
      const seen = new Set();
      // One live-forest read for the whole recall (only when a procedure is actually listed below and the view is
      // "now"): each listed procedure gets a compact "other live branches under this goal" hint in renderRecall, so a
      // model choosing a route sees that alternatives exist without having to open every candidate with loci_get.
      let branchForest;
      for (const page of classPages) {
        for (const hit of page.hits ?? []) {
          const id = hit.id ?? hit.entry?.id;
          if (typeof id !== 'string' || seen.has(id)) continue;
          seen.add(id);
          // An `asOf` answer must be the revision that was current then. `store.get(id)` returns the head — the present
          // wording — which is exactly the failure `asOf` exists to prevent. The search already selected the historical
          // revision and carries its revision number on the hit, so read that row instead. For "now" queries the head is
          // the right row, and the old guard (skip rows that have been closed) stays in force only for those queries:
          // a historical revision is normally closed by the edit that superseded it and must not be dropped.
          const entry =
            asOf !== undefined
              ? store.get(id, { revision: Number.isSafeInteger(hit.revision) ? hit.revision : undefined }).entry
              : store.get(id).entry;
          if (entry === undefined) continue;
          // 8.6.235 (round 290): this guard used to drop every row with a non-null validTo, which also dropped a
          // future-valid entry that search already judged live (valid_to > now). Only a row closed by this instant is
          // skipped; when `asOf` is set, search's historic predicate already chose the revision (which normally closes
          // later), so the guard does not apply there.
          if (asOf === undefined && entry.validTo !== null && entry.validTo !== undefined && Number(entry.validTo) <= wallNow) continue;
          const kind = entry.class ?? 'episode';
          if (onlyClass !== undefined && kind !== onlyClass) continue;
          if (groups[kind] === undefined) continue;
          const withReading = withClock(entry, now);
          // Carry the provenance onto the grouped entry. `store.get` returns the row, but the labels are assembled by the
          // search from the node table, and they are the readable half of the path.
          withReading.path = hit.path ?? entry.path ?? null;
          withReading.pathLabels = hit.pathLabels ?? [];
          if (kind === 'procedure' && asOf === undefined) {
            try {
              if (branchForest === undefined) {
                // The hint must count the same live branches `loci_get` lists for this caller: loci_get reads every
                // readable scope (session+workspace+project+global as configured), not the narrowed `scope` a recall
                // may have asked for. Counting with the narrowed keys made a scoped recall say "2 live" while the
                // loci_get it points to said 3 (8.6.32).
                const readableKeys = readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') });
                branchForest = readProcedureForest(store.db, { scopeKeys: readableKeys, now: typeof store.now === 'function' ? store.now() : Date.now() });
              }
              const branchContext = branchContextFromForest(branchForest, entry);
              if (branchContext !== null) withReading.procedureBranches = branchContext;
            } catch {
              /* branch hints are optional context; recall still answers with the entry itself */
            }
          }
          groups[kind].push(withReading);
        }
      }
      // Size and allowance per entry, from the same view the axis uses: `p` is not on the stored row, and a budget without a position
      // would give every memory the entrance's allowance.
      const positions = new Map(store.muPositions().entries.map((entry) => [entry.id, entry]));
      const params = budgetParameters();
      for (const kind of Object.keys(groups)) {
        groups[kind] = groups[kind].map((entry) => {
          const position = positions.get(entry.id);
          const bytes = utf8Bytes(entry.body);
          return { ...entry, p: position?.p ?? null, ...budgetFor({ bytes, p: position?.p, class: entry.class }, params) };
        });
        groups[kind].sort((a, b) => a.drift - b.drift);
        groups[kind] = groups[kind].slice(0, limit);
      }

      // Use is recorded only for entries actually shown, after the per-group slice (the old loop marked every hit on the
      // internal fetch page, including entries sliced off). An as-of read of historical wording is not evidence that the
      // present head is in use, so it records no usage at all. Z.40 review fix.
      if (asOf === undefined) {
        for (const list of Object.values(groups)) {
          for (const entry of list) {
            try {
              store.recordHit(entry.id, {
                sessionId: context.sessionId,
                workspace: context.scopes?.workspace,
                mu: now,
              });
            } catch (error) {
              // 8.6.228 (round 282): recordHit refuses a high-confidence secret under the reject policy; hit telemetry
              // must never fail a read, and the refused secret was not stored.
              if (!(error instanceof MemoryRejectedError)) throw error;
            }
          }
        }
      }
      const returned = Object.values(groups).reduce((sum, list) => sum + list.length, 0);
      // What matched before the per-group slice. Each page's `total` is the search's count of matching entries inside its
      // bounded ranking window — not the number of hits on the page it handed over: that page is capped by recall's
      // internal fetch size (`limit * 4`, at most 50), so counting it under-reported "matched" whenever more existed.
      // With `class` set there is one class-scoped page (8.6.8); with no class, each class page contributes its own
      // window (8.6.12), so the total is the sum across classes instead of one dominant class's shared window.
      const allPagesCounted = classPages.every((page) => Number.isFinite(page.total));
      const matched = allPagesCounted ? classPages.reduce((sum, page) => sum + page.total, 0) : seen.size;
      const total = Math.max(returned, matched);
      // `partial` / `hasMore` must also carry the search's own partial signal: the full-text window can be full, or
      // matchedTotal can exceed the admitted hits, while every page's total still equals what was returned. Checking
      // only `returned < total` reported a complete answer when the search had already said it was partial (8.6.12).
      const incomplete = returned < total || classPages.some((page) => page.partial === true);
      const withheld = classPages.reduce((sum, page) => sum + Number(page.withheld ?? 0), 0);
      const tookMs = classPages.reduce((sum, page) => sum + Number(page.tookMs ?? 0), 0);
      const channels = [...new Set(classPages.flatMap((page) => page.channels ?? []))];
      // Search was asked to defer its own usage/audit line; record it once here with the entries the caller actually sees.
      try {
        store.recordRecall?.({
          sessionId: context.sessionId,
          scopeKey: context.scopes?.workspace,
          query,
          total,
          returned,
          tookMs,
          channels,
          hits: asOf === undefined ? Object.values(groups).flat().map((entry) => entry.id) : [],
        });
      } catch {
        /* usage recording must not fail the read */
      }
      return {
        query,
        now,
        // The instant the answer describes, or null for "now". Echoed so the reader can see which world it is reading.
        asOf: asOf ?? null,
        total,
        returned,
        // No cursor: recall answers one question and does not paginate. Saying so explicitly is better than omitting the field,
        // because a caller that sees only `hasMore` would go looking for a cursor that does not exist.
        hasMore: incomplete,
        cursor: null,
        partial: incomplete,
        // Reported through the structured value as well as the rendered text: the renderer is the only consumer today, but a
        // value-only field is what the panel and any future caller read, and one that exists in neither is not a feature.
        withheld,
        groups,
        note:
          total === 0
            ? 'nothing remembered about this; do not treat that as evidence that nothing is true'
            : 'drift is how far the entry has moved since it was last looked at — it is a ruler, not an instruction',
        // The next step belongs in the result rather than in the standing protocol block: it is reference material
        // needed only after deciding to reconcile, so it should cost tokens per recall, not per turn.
        reconcile:
          total === 0
            ? null
            : 'after using an entry, record what you concluded with loci_revise: keep (still true), modify (world ' +
              'changed it), compress (too long), contest (doubt, no evidence yet), prune (dead). If the claim itself ' +
              'flipped, add change=claim so the old aliases and evidence are not inherited.',
      };
    },
  };

  /**
   * The single write-back entry point for changing an existing entry.
   *
   * Every action here is a decision about content, so the caller names the action and gives a reason. `keep` is a
   * first-class answer and not a no-op: a store that can only act on what it looks at will steadily destroy itself,
   * and `keep` is what resets the clock for an entry that turned out to still be right.
   */
  const revise = {
    name: 'loci_revise',
    description:
      'Change an existing memory: pick an action and say why. keep means "I looked and it still holds" — it changes ' +
      'nothing and resets the drift, and it is the right answer more often than any other action. contest records a ' +
      'doubt with its evidence and leaves the decision to a person. For rewrites, change says whether the claim ' +
      'survived: wording keeps the old title searchable, claim does not. For action modify, content is the new body, ' +
      'and the structured fields recall also shows are kept unless passed explicitly: procedure goal / steps / ' +
      'outcomeKey / verifyCmd / when, boundary constraint / exceptions, episode when / attempt / outcome / next. When a claim ' +
      'changed, pass the structured fields that changed too, otherwise recall will show the old goal or steps next ' +
      'to the new body. Pass title as well on action modify when the old title no longer describes the entry ' +
      '(a wording change keeps the old title searchable as an alias; a claim/reversal does not). When a ' +
      'claim/reversal modify updates only some structured fields, the result lists the ones that still hold ' +
      'their previous values so a stale goal, steps or constraint is not left beside the new body unnoticed.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id.' },
        action: {
          type: 'string',
          enum: ['compress', 'prune', 'generalize', 'merge', 'delete', 'modify', 'strengthen', 'keep', 'contest', 'archive', 'unarchive'],
          description:
            'compress/prune/generalize/modify need content; merge folds target ids into id; delete soft-deletes; ' +
            'archive/unarchive set aside/restore; strengthen records confirmed use; keep = looked, unchanged; contest = a doubt.',
        },
        content: { type: 'string', description: 'The new body for compress/prune/generalize/modify.' },
        target: { type: 'array', items: { type: 'string' }, description: 'Source ids to fold in, for merge.' },
        reason: { type: 'string', description: 'Why this change. Required for everything except keep.' },
        change: {
          type: 'string',
          enum: ['wording', 'claim', 'reversal'],
          description:
            'wording = same claim, better words (default); claim = the fact changed; reversal = the old claim was ' +
            'wrong. Only wording inherits the old title and birth reading.',
        },
        kind: {
          type: 'string',
          enum: ['conflict', 'gap', 'too-strong', 'redundant', 'stale', 'undecidable', 'orphan', 'nondeterministic'],
          description: 'For contest: which kind of defect you observed.',
        },
        evidence: { type: 'string', description: 'For contest: the observation that made you doubt it. Required.' },
        aliases: {
          type: 'array',
          items: { type: 'string' },
          description: 'Old terms that still fairly describe the new claim, when change is claim or reversal.',
        },
        title: { type: 'string', description: 'New title (action modify only). Use when the old title no longer describes the entry; wording changes keep the old title as a searchable alias.' },
        goal: { type: 'string', description: 'procedure (modify): updated goal.' },
        steps: {
          type: 'array',
          items: { type: 'string' },
          description: 'procedure (modify): updated ordered steps; non-empty.',
        },
        outcomeKey: { type: 'string', description: 'procedure (modify): updated observable outcome.' },
        verifyCmd: { type: 'string', description: 'procedure (modify): updated verification command (stored and rendered, never run).' },
        when: { type: 'string', description: 'procedure or episode (modify): updated applicability condition / situation.' },
        constraint: { type: 'string', description: 'boundary (modify): the updated rule itself, as must or must-not.' },
        exceptions: {
          type: 'array',
          items: { type: 'string' },
          description:
            'boundary (modify): replace the explicit exceptions with these single-line items (one per array item). ' +
            'Pass [] to clear them; omit to keep the existing list.',
        },
        attempt: { type: 'string', description: 'episode (modify): updated attempt.' },
        outcome: { type: 'string', description: 'episode (modify): updated outcome.' },
        next: { type: 'string', description: 'episode (modify): updated next step.' },
      },
      required: ['id', 'action'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderRevise(value) }],
    },
    timeoutMs: 20_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const id = str(args, 'id', { required: true, maxChars: 64 });
      const action = oneOf(
        args,
        'action',
        ['compress', 'prune', 'generalize', 'merge', 'delete', 'modify', 'strengthen', 'keep', 'contest', 'archive', 'unarchive'],
        undefined,
      );
      if (action === undefined) throw new Error('action is required');
      // **A session may not rewrite a memory it cannot see.**
      //
      // This guard lived on `loci_write`, which this refactor deleted, and it was not carried over — so for one commit
      // the mutation path had no scope check at all: any session could revise, merge or delete any entry in the store by
      // id. `loci_get` kept its guard, which is how the gap was found: the read path was protected and the write path
      // was not, the exact inversion that makes a bug like this survive review.
      const context = execContext(exec, deps);
      assertInScope(store, id, readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') }), action);
      const reason = str(args, 'reason', { fallback: undefined, maxChars: 400 });
      const change = oneOf(args, 'change', ['wording', 'claim', 'reversal'], 'wording');

      if (action === 'keep') {
        const entry = store.touch(id);
        return { action, entry: withClock(entry, store.muNow()), changed: false };
      }

      if (action === 'contest') {
        const evidence = requiredText(args, 'evidence', { maxChars: 2000 });
        const kind = oneOf(
          args,
          'kind',
          ['conflict', 'gap', 'too-strong', 'redundant', 'stale', 'undecidable', 'orphan', 'nondeterministic'],
          undefined,
        );
        if (evidence === undefined) throw new Error('contest requires evidence: a doubt without an observation is a guess');
        const result = store.contest(id, { kind, evidence, note: reason });
        return { action, entry: withClock(result.entry, store.muNow()), changed: false, contest: result.contest };
      }

      // Archiving is the third answer beside "keep" and "delete": the memory is still true, and the person simply does
      // not want it turning up. Deleting would be a lie about the world; keeping it active is what makes recall noisy.
      if (action === 'archive' || action === 'unarchive') {
        const entry = store.archive(id, action === 'archive', { actor: 'tool', reason });
        return { action, entry: withClock(entry, store.muNow()), changed: true };
      }

      if (action === 'merge') {
        const target = strList(args, 'target', { maxItems: 10, maxChars: 64 }) ?? [];
        if (target.length === 0) throw new Error('merge requires target ids');
        const merged = store.merge({ targetId: id, sourceIds: target, reason, change });
        return { action, entry: withClock(merged.entry, store.muNow()), changed: true, merged: merged.merged };
      }

      if (action === 'delete') {
        const entry = store.forget(id, { actor: 'model' });
        return { action, entry, changed: true };
      }

      if (action === 'strengthen') {
        if (reason === undefined) throw new Error('strengthen requires a reason');
        const entry = store.strengthen(id, { reason });
        return { action, entry: withClock(entry, store.muNow()), changed: true };
      }

      // compress / prune / generalize / modify all end in a rewritten body. The size before the rewrite is captured so the answer can
      // say what it accomplished — "compressed" without a number is a claim, not a measurement.
      const priorBytes = (() => {
        try {
          return utf8Bytes(store.get(id).entry?.body);
        } catch {
          return null;
        }
      })();
      // compress / prune / generalize / modify all end in a rewritten body.
      const content = requiredText(args, 'content', { maxChars: 8000 });
      if (content === undefined) throw new Error(`${action} requires content`);
      // Round 38: content is the new body; the structured fields recall renders beside it (goal / steps / outcomeKey /
      // when / verifyCmd on a procedure, constraint on a boundary, when / attempt / outcome / next on an episode)
      // stay as they were unless the caller passes them. Updating the body alone used to leave the old goal and steps
      // on screen next to the new claim. Only `modify` may change them; a class mismatch or empty value is refused
      // before any write, so a rejected revise leaves the entry at its previous revision.
      const currentEntry = store.get(id).entry;
      const cls = currentEntry.class;
      const structured = {};
      const fieldsUpdated = [];
      if (args.title !== undefined) {
        structured.title = str(args, 'title', { required: true, maxChars: 200 });
        fieldsUpdated.push('title');
      }
      const takeString = (arg, key, maxChars, label = arg) => {
        if (args[arg] === undefined) return;
        structured[key] = str(args, arg, { required: true, maxChars });
        if (!fieldsUpdated.includes(label)) fieldsUpdated.push(label);
      };
      const takeOnly = (allowed, fieldLabel) => {
        if (args[fieldLabel] === undefined) return;
        if (!allowed.includes(cls)) throw new Error(`${fieldLabel} can only be set on a ${allowed.join(' or ')}`);
      };
      for (const [arg, allowed] of [
        ['goal', ['procedure']],
        // 8.6.264 (round 319): steps is as class-specific as goal / outcomeKey / verifyCmd; omitting it from this
        // guard let a boundary or episode call pass steps (or a compress call pass steps) and succeed with the field
        // silently dropped — the caller believed the steps existed on the entry while nothing was stored.
        ['steps', ['procedure']],
        ['outcomeKey', ['procedure']],
        ['verifyCmd', ['procedure']],
        ['constraint', ['boundary']],
        ['exceptions', ['boundary']],
        ['attempt', ['episode']],
        ['outcome', ['episode']],
        ['next', ['episode']],
      ]) takeOnly(allowed, arg);
      if (args.when !== undefined && !['procedure', 'episode'].includes(cls)) throw new Error('when can only be set on a procedure or episode');
      if (cls === 'procedure') {
        takeString('goal', 'goal', 300);
        takeString('outcomeKey', 'outcomeKey', 300);
        takeString('verifyCmd', 'verifyCmd', 500);
        takeString('when', 'whenCondition', 1000, 'when');
        if (args.steps !== undefined) {
          const steps = strList(args, 'steps', { maxItems: 30, maxChars: 500 }) ?? [];
          if (steps.length === 0) throw new Error('steps cannot be empty: a procedure needs steps');
          structured.steps = steps;
          fieldsUpdated.push('steps');
        }
      } else if (cls === 'boundary') {
        takeString('constraint', 'whenCondition', 500, 'constraint');
        if (args.exceptions !== undefined) {
          const parsed = strList(args, 'exceptions', { maxItems: 20, maxChars: 300 });
          if (parsed === undefined) throw new Error('exceptions must be an array of strings');
          structured.exceptions = [...new Set(parsed)];
          fieldsUpdated.push('exceptions');
        }
      } else if (cls === 'episode') {
        takeString('when', 'whenCondition', 1000, 'when');
        takeString('attempt', 'attempt', 1200, 'attempt');
        takeString('outcome', 'outcome', 1000, 'outcome');
        takeString('next', 'next', 1200, 'next');
      }
      if (fieldsUpdated.length > 0 && action !== 'modify') {
        throw new Error('fields (title, goal, steps, outcomeKey, verifyCmd, when, constraint, exceptions, attempt, outcome, next) can only be updated with action modify');
      }
      const updated = store.update(id, {
        body: content,
        change,
        revisionReason: reason ?? action,
        aliases: strList(args, 'aliases', { maxItems: 16, maxChars: 120 }),
        ...structured,
      });
      const entry = withClock(updated.entry, store.muNow());
      const position = store.muPositions().entries.find((row) => row.id === id);
      let fieldsHint;
      if (action === 'modify' && fieldsUpdated.length === 0) {
        if (cls === 'procedure') fieldsHint = 'structured fields unchanged: goal / steps / outcomeKey / when / verifyCmd keep their previous values and recall shows them beside this new body — call loci_revise modify again with the changed ones (goal, steps, outcomeKey, when, verifyCmd) if the claim moved, and pass title too when the old title no longer fits.';
        else if (cls === 'boundary') fieldsHint = 'structured fields unchanged: the boundary constraint keeps its previous value and recall shows it as when; exceptions keep their previous list; pass constraint or exceptions if they changed, and title too when the old title no longer fits.';
        else fieldsHint = 'structured fields unchanged: when / attempt / outcome / next keep their previous values; pass them if they changed, and title too when the old title no longer fits.';
      } else if (action === 'modify' && (change === 'claim' || change === 'reversal')) {
        // A claim/reversal modify that passes only some fields leaves the rest showing the old claim beside the new
        // body. Do not block the write, but say exactly which fields still hold previous values so the caller can
        // review them (observed in the round-41 valentines run: goal was updated while steps kept blue-lantern-42).
        const labels = { procedure: ['goal', 'steps', 'outcomeKey', 'when', 'verifyCmd'], boundary: ['constraint', 'exceptions'], episode: ['when', 'attempt', 'outcome', 'next'] };
        const kept = (labels[cls] ?? []).filter((label) => !fieldsUpdated.includes(label));
        const notes = [];
        if (kept.length > 0) notes.push(`structured fields not updated: ${kept.join(' / ')} keep their previous values and recall shows them beside this new body; pass any that changed.`);
        if (!fieldsUpdated.includes('title')) notes.push('title was not changed; pass title if the old title no longer fits.');
        if (notes.length > 0) fieldsHint = notes.join(' ');
      }
      return {
        action,
        entry,
        changed: true,
        fieldsUpdated,
        ...(fieldsHint === undefined ? {} : { fieldsHint }),
        size: {
          before: priorBytes,
          after: utf8Bytes(entry.body),
          ...budgetFor({ bytes: utf8Bytes(entry.body), p: position?.p, class: entry.class }, budgetParameters()),
        },
      };
    },
  };

  /**
   * Write a new memory, with the shape its class requires.
   *
   * The three classes are not three labels on the same object: each is a claim of a different kind, and each one can
   * be wrong in a way the others cannot. So each has something it must supply, and a missing piece is a refusal
   * rather than a default — a default would silently record a weaker claim than the caller meant to make.
   */
  const record = {
    name: 'loci_record',
    description:
      'Save something learned, in one of three shapes. episode = what was tried and what happened (situation, ' +
      'attempt, outcome, next). procedure = how to do it (goal, steps, outcomeKey, verifyCmd). boundary = what must ' +
      'not happen, plus the observation that showed why; a boundary may list explicit exceptions (single-line items). ' +
      'Every shape needs evidence a reader can point at. Best ' +
      'recorded after a failure that was then solved.',
    parameters: {
      type: 'object',
      properties: {
        class: {
          type: 'string',
          enum: ['episode', 'boundary', 'procedure'],
          description: 'episode = what I know happened; boundary = what I may not do; procedure = what I can do.',
        },
        title: { type: 'string', description: 'One line, self-contained.' },
        body: { type: 'string', description: 'The detail: what a future session needs to act on this.' },
        scope: { type: 'string', enum: SCOPES, description: 'Default workspace. Use global only for user-wide rules.' },
        // episode
        situation: { type: 'string', description: 'episode: what the task or trigger was.' },
        attempt: { type: 'string', description: 'episode: what I was trying to do.' },
        outcome: { type: 'string', description: 'episode: what actually happened.' },
        next: { type: 'string', description: 'episode: what to do differently next time.' },
        evidence: {
          type: 'string',
          description:
            'every class: the observation this rests on — a tool call id, a command and its output, a file ' +
            'and line. Required: a result you cannot point at is a guess. The call id of ' +
            'this very invocation is attached automatically, so citing the call you are in is enough.',
        },
        // procedure
        goal: { type: 'string', description: 'procedure: what the steps achieve.' },
        when: { type: 'string', description: 'procedure: the conditions the steps hold under.' },
        steps: { type: 'array', items: { type: 'string' }, description: 'procedure: the ordered steps.' },
        outcomeKey: {
          type: 'string',
          description:
            'procedure: the observable end state. Same goal and outcome with different steps = an alternative, ' +
            'not a duplicate.',
        },
        verifyCmd: { type: 'string', description: 'procedure: how to re-run and confirm it still works.' },
        // boundary
        constraint: { type: 'string', description: 'boundary: the rule itself, as must/must-not.' },
        strength: {
          type: 'string',
          enum: ['hard', 'soft', 'advisory'],
          description: 'boundary: hard refuses, soft warns, advisory only records. Default hard.',
        },
        exceptions: {
          type: 'array',
          items: { type: 'string' },
          description:
            'boundary: explicit cases where the rule does not apply, one single-line exception per array item ' +
            '(newlines are refused; empty items are refused). Omitted = no exceptions.',
        },
      },
      required: ['class', 'title', 'body'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderWrite(value) }],
    },
    timeoutMs: 20_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const context = execContext(exec, deps);
      const cls = oneOf(args, 'class', ['episode', 'boundary', 'procedure'], undefined);
      if (cls === undefined) throw new Error('class is required: episode, boundary or procedure');
      const title = str(args, 'title', { required: true, maxChars: 200 });
      const body = str(args, 'body', { required: true, maxChars: 8000 });
      const scopeKind = oneOf(args, 'scope', SCOPES, 'workspace');
      const evidence = requiredText(args, 'evidence', { maxChars: 4000 });
      const scopeKeys = readScopeKeys(context.scopes, { scope: scopeKind, includeGlobal: false });

      // Every class below requires an observation, and the requirement is enforced here — so by the time this call
      // reaches the store the grounding is guaranteed, and the tool says so instead of leaving the store to guess.
      //
      // `candidate` was a quarantine for v1's extractor, which produced memories nobody had vouched for. There is no
      // extractor now: the author is the working model and the observation is stored beside the claim. Requiring a
      // person to approve each of these is not a safety measure, it is the tax that stalled this product the first
      // time — thirteen captured candidates that were never reviewed, and one entry ever reaching a prompt.
      const status = 'active';

      // 8.6.174 (round 223): a boundary's explicit exceptions can be given at record time, one single-line item per
      // array item (the same rule every storage path enforces); other classes refuse the field rather than ignoring it.
      if (args.exceptions !== undefined && cls !== 'boundary') throw new Error('exceptions can only be set on a boundary');
      let boundaryExceptions;
      if (args.exceptions !== undefined) {
        const parsed = strList(args, 'exceptions', { maxItems: 20, maxChars: 300 });
        if (parsed === undefined) throw new Error('exceptions must be an array of strings');
        boundaryExceptions = [...new Set(parsed)];
      }
      // Each class states what it must supply, and refuses rather than filling in a default.
      let fields = {};
      if (cls === 'episode') {
        for (const key of ['situation', 'attempt', 'outcome', 'next']) {
          if (str(args, key, { fallback: undefined, maxChars: 2000 }) === undefined) {
            throw new Error(`an episode needs ${key}: without it the entry records that something happened but not what`);
          }
        }
        if (evidence === undefined) {
          throw new Error('an episode needs evidence: a tool call or its output, because a result you cannot point at is a guess');
        }
        fields = {
          // v15: the names finally match what they hold. `situation` still lands in `when_condition`, because a
          // boundary uses that column for the same idea — the condition the entry applies under.
          whenCondition: str(args, 'situation', { maxChars: 1000 }),
          attempt: str(args, 'attempt', { maxChars: 1000 }),
          next: str(args, 'next', { maxChars: 1000 }),
          outcome: str(args, 'outcome', { maxChars: 1000 }),
        };
      } else if (cls === 'procedure') {
        const steps = strList(args, 'steps', { maxItems: 30, maxChars: 500 }) ?? [];
        if (steps.length === 0) throw new Error('a procedure needs steps');
        const verifyCmd = str(args, 'verifyCmd', { fallback: undefined, maxChars: 500 });
        if (verifyCmd === undefined) {
          throw new Error('a procedure needs verifyCmd: a procedure nobody can re-run is a story about the past');
        }
        if (evidence === undefined) {
          // Until `verifyCmd` is actually executed (still to come), the grounding for "this was run end to end" is the
          // observation of that run. Requiring it is what stops a procedure from being a plausible-looking guess.
          throw new Error('a procedure needs evidence: the output of running it end to end');
        }
        const goal = str(args, 'goal', { fallback: undefined, maxChars: 300 });
        if (goal === undefined) throw new Error('a procedure needs goal');
        const outcomeKey = str(args, 'outcomeKey', { fallback: undefined, maxChars: 300 });
        if (outcomeKey === undefined) throw new Error('a procedure needs outcomeKey: the observable end state');
        fields = {
          goal,
          outcomeKey,
          steps,
          verifyCmd,
          whenCondition: str(args, 'when', { fallback: null, maxChars: 1000 }),
        };
      } else {
        const constraint = requiredText(args, 'constraint', { maxChars: 500 });
        if (constraint === undefined) {
          throw new Error('a boundary needs constraint: the rule itself, stated as must or must-not');
        }
        if (evidence === undefined) {
          throw new Error('a boundary needs evidence: the observation that showed why the rule exists');
        }
        fields = {
          strength: oneOf(args, 'strength', ['hard', 'soft', 'advisory'], 'hard'),
          whenCondition: constraint,
          ...(boundaryExceptions === undefined ? {} : { exceptions: boundaryExceptions }),
        };
      }

      // A new entry sits at the entrance, so its allowance is the anchor. This is the one moment when a long memory is not a fault.
      const budget = budgetFor(
        { bytes: utf8Bytes(body), p: Number(budgetParameters().entranceDepth ?? 400), class: cls },
        budgetParameters(),
      );
      const result = store.write({
        class: cls,
        scope: scopeKind,
        scopeKey: scopeKeys[0] ?? context.scopes.workspace,
        scopeLabel: scopeKind,
        title,
        body,
        trustSource: 'tool',
        // The evidence requirement is enforced above, so this writes with its grounding established. Saying so here —
        // rather than leaving the store to infer it from the presence of an evidence field — is what keeps the old
        // conservative fallback intact for callers that merely happen to carry a citation.
        status,
        // The quote is what a person reads; the call id is what a machine can follow. Both belong to the evidence, because
        // "I saw this" is only checkable if you can say where you saw it.
        evidence: {
          quote: evidence,
          ...(context.callId === undefined ? {} : { callId: context.callId }),
          ...(context.rootCallId === undefined || context.rootCallId === context.callId
            ? {}
            : { rootCallId: context.rootCallId }),
        },
        sourceSession: context.sessionId,
        // The session is the directory: record which conversation produced this, and what it was called.
        sourceSessionTitle: titleOfSession(context, str(args, 'sessionTitle', { fallback: undefined, maxChars: 200 })) ?? null,
        hitSessions: [{ id: context.sessionId, workspace: context.scopes?.workspace, mu: store.muNow() }],
        // v14: the memory's place in the provenance tree. This is what lets a later reader decide whether the memory
        // applies to their situation from the path alone — without opening it.
        ...writeProvenance(context, titleOfSession(context, str(args, 'sessionTitle', { fallback: undefined, maxChars: 200 })), deps),
        ...fields,
      });
      // The write is stored; titles for other sessions that still lack one are filled as a side effect of ordinary work, not on a timer.
      pokeTitleBackfill();
      // 8.6.189 (round 241): feedback rides on the write again. The note is deterministic: an entry stored in a
      // scope this session does not read will never be injected here. `scopeKeys` above is the write target; the
      // feedback check needs the caller's full readable set (session/workspace/project and, if enabled, global).
      const readableKeys = readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') });
      const notes = writeFeedback({ entry: result.entry, scopeKeys: readableKeys });
      return { ...result, budget, ...(notes.length === 0 ? {} : { feedback: notes }) };
    },
  };

  /**
   * Ask for a lesson to be promoted into the governance file.
   *
   * It only ever proposes. The proposal is stored as a boundary in a proposed state so it survives the session that
   * raised it — a proposal that lives only in a tool result would disappear exactly when it became worth acting on,
   * which is after it has been hit across several conversations.
   */
  const graduate = {
    name: 'loci_graduate',
    description:
      'Propose that something earned a place in AGENTS.md. Use it when an entry has been hit across several different ' +
        'conversations — not because it feels important. This only ever proposes: the proposal is recorded in ' +
        'the audit log and a person decides. The plugin never edits AGENTS.md itself, because a wrong rule in a file ' +
        'that loads every turn would be wrong everywhere at once.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'The memory to promote.' },
        text: { type: 'string', description: 'The exact lines you propose adding to AGENTS.md.' },
        why: { type: 'string', description: 'Why this earned promotion, with the evidence: which sessions needed it.' },
      },
      required: ['id', 'text', 'why'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderGraduate(value) }],
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const id = str(args, 'id', { required: true, maxChars: 64 });
      const text = requiredText(args, 'text', { maxChars: 4000 }) ?? (() => { throw new Error('text is required'); })();
      const why = requiredText(args, 'why', { maxChars: 2000 }) ?? (() => { throw new Error('why is required'); })();
      // 8.6.202 (round 255): a graduation proposal mutates the entry's lineage and returns its hit span, so it is an
      // id-addressed write like revise/get and must honor the same session read set. This guard was missing: a session
      // could append a proposal to a foreign scope's entry by id and read back sessions/workspaces counts.
      const context = execContext(exec, deps);
      assertInScope(store, id, readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') }), 'loci_graduate');
      return store.proposeGraduation(id, { text, why });
    },
  };

  const get = {
    name: 'loci_get',
    description:
      'Read one memory in full by id, with its revision history and the verbatim evidence behind it. ' +
      'Use after loci_recall, or when an entry carries an id you need the details of. ' +
      'Cite the current revision, not an old one.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id, e.g. m_01J...' },
        revision: { type: 'integer', description: 'Read one historical revision instead of the current one.' },
        asOf: { type: 'string', description: 'Read the revision that was current at this ISO 8601 instant (e.g. 2026-11-20 or 2026-11-20T08:00:00Z); omit for now.' },
        includeHistory: { type: 'boolean', description: 'Include every revision (default true).' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderGet(value) }],
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const id = str(args, 'id', { required: true, maxChars: 64 });
      const revision = int(args, 'revision', { min: 1 });
      const asOf = parseAsOf(args);
      const includeHistory = bool(args, 'includeHistory', true);
      if (asOf !== undefined && revision !== undefined) throw new Error('pass either revision or asOf, not both');
      const context = execContext(exec, deps);
      assertInScope(store, id, readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') }), 'loci_get');
      // `asOf` is the wall-clock twin of `revision`: the revision that was current at that instant (recorded by then,
      // its event-time interval covering the instant, not yet superseded or deleted then). No qualifying revision is an
      // answer — "nothing was current then" — not an error; the store returns `{ entry: undefined, history: [], asOf }`.
      const result = asOf !== undefined ? store.getAsOf(id, asOf, { includeHistory }) : store.get(id, { revision, includeHistory });
      // The readable labels for the entry's provenance path. Recall hits already carry them; a get by id used to
      // print none — attaching them here lets `loci_get` show the same `from:` origin as a recall result. The
      // helper is best effort: a missing node table (old database mid-migration) leaves the entry untouched.
      if (result?.entry !== undefined) attachPathLabels(store, [result.entry]);
      // Procedure branches visible to the model (round 66): opening a current procedure also shows the other live
      // branches under the same normalized goal — the tree the CLI/API already present, beside the single row the
      // model asked for. Historical reads (revision / asOf) describe a past world; attaching today's siblings would mix
      // two instants, so they get none. Best effort: optional context must never fail the read itself.
      if (result?.entry?.class === 'procedure' && asOf === undefined && revision === undefined) {
        try {
          const scopeKeys = readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') });
          const branches = procedureBranchContext(store, result.entry, { scopeKeys });
          if (branches !== null) result.procedureBranches = branches;
        } catch {
          /* branch context is context only; the entry itself is still a complete answer */
        }
      }
      // A read counter is what separates "the index line was enough" from "the model had to open it". It must never fail
      // the read itself. A historical read answers a question about the past; it is not evidence that the present head is
      // in use, so only reads of the current revision advance the counter — whether the past was named by `asOf` or by
      // an explicit older `revision`. A revision closed by a later edit keeps status `superseded` forever, so that status
      // is what marks a non-head read; the head (active, archived-active or soft-deleted) still counts as it always did.
      if (result?.entry !== undefined && asOf === undefined && result.entry.status !== 'superseded') {
        try {
          store.recordRead(result.entry.id);
        } catch {
          /* counting is best effort */
        }
      }
      return result;
    },
  };


  // The one measurement the product claim rests on: does memory make an answer better, and what does it
  // cost. It lives here rather than in a script because the model route is only reachable from inside the
  // Host — no API key is visible to a child process.
  const answerEval = {
    name: 'loci_answer_eval',
    description:
      'Measure whether memory improves answers. Runs a fixed fixture of invented facts that no model could know, ' +
      'asks each question twice — once alone, once with the block the plugin would inject — then grades the ' +
      'answers automatically and reports the byte cost of each condition. Two control questions have no stored ' +
      'fact: a confident answer there is an invention, not a win.',
    parameters: {
      type: 'object',
      properties: {
        questions: {
          type: 'number',
          description:
            'How many fixture questions, 1-5. Defaults to 2. Each question costs two model calls at roughly half a minute each, plus two control calls that always run first. Must be a whole number from 1 to 5 (a numeric string is still accepted); fractions, booleans, arrays, objects, non-numeric or blank strings and out-of-range values are tool errors.',
        },
        dryRun: { type: 'boolean', description: 'Seed the fixture and stop before calling the model. Must be a boolean (default false); any other type is a tool error.' },
      },
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderAnswerEval(value) }],
    },
    // Sized to the work, not to a guess: six bounded calls at 30–40 s each. The framework timeout only
    // stops waiting — it does not cancel the request — so the work itself has to finish inside it.
    timeoutMs: 300_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      // 8.6.121: validate the two arguments with the same helpers the other tools use, before touching the model route
      // or seeding anything. Previously `questions` went through Number.isFinite(args?.questions) and was silently
      // coerced/clamped: 0 and -1 ran 1, 2.5 ran 2, '5' / 'abc' / '' / true ran the default 2, 9 ran all 5 fixture
      // questions; and `args?.dryRun === true` meant dryRun: 'true' or dryRun: 1 silently became false and ran the model
      // (four model calls for one question in the baseline probe). Numeric strings remain accepted for questions (the
      // host tools' int() convention); booleans, arrays and objects are refused by int() itself since 8.6.122.
      const questions = int(args, 'questions', { fallback: 2, min: 1, max: 5 });
      const dryRun = bool(args, 'dryRun', false);
      const context = execContext(exec, deps);
      const complete = deps.modelComplete?.();
      if (complete === undefined) return { error: 'no model route available' };
      return runAnswerEval({
        store,
        scopes: context.scopes,
        complete,
        limit: questions,
        dryRun,
        log,
      });
    },
  };

  // The four entry points plus `get`, which reads one entry and its history by id — something recall cannot do.
  //
  // `stats` and `answerEval` are diagnostics and are not registered by default: a model doing a task does not need
  // them, and every tool in the list is charged to every turn. `stats` is reached over HTTP by the panel. `answerEval`
  // is not — it needs the Host's model route, which no child process can see, so leaving it unregistered made the one
  // measurement the product claim rests on unreachable (`answerEval: true` opts into it for a session).
  // `config` is the plugin's reader (a function), not a plain object: a property check on it was always false and the
  // tool was never registered even with `answerEval: true`. Accept both shapes so a unit test can still pass an object.
  const answerEvalOn = typeof config === 'function' ? config('answerEval') === true : config?.answerEval === true;
  return answerEvalOn ? [recall, record, get, revise, graduate, answerEval] : [recall, record, get, revise, graduate];
}

/**
 * Register every tool on the plugin context.
 * @param ctx - plugin context with `tools`.
 * @param deps - dependencies forwarded to {@link createTools}.
 */
export function registerTools(ctx, deps) {
  const disposers = [];
  for (const tool of createTools(deps)) disposers.push(ctx.tools.register(tool));
  return () => {
    for (const dispose of disposers) dispose();
  };
}

// --------------------------------------------------------------- rendering

/**
 * A string argument that must actually carry something.
 *
 * `str()` returns the trimmed value, so an argument passed as `""` or `"   "` comes back as a present-but-empty string
 * and sails past every `=== undefined` check. That turned "an episode needs evidence" into a gate a single empty string
 * could walk through — the check was on the wrong property.
 */
function requiredText(args, key, options = {}) {
  const value = str(args, key, { fallback: undefined, maxChars: options.maxChars });
  if (value === undefined || value.trim().length === 0) return undefined;
  return value;
}

/**
 * Drift bands.
 *
 * These are labels, not instructions: an entry in `stale` may still be exactly right, and `keep` is a normal answer.
 * The thresholds are about 3 and 10 working days at the measured rate of 30 μ/day, and they are uncalibrated — they
 * exist so the reader has a scale to read against, not so the system can act on its own.
 */
const DRIFT_BANDS = [
  { band: 'fresh', below: 100 },
  { band: 'aging', below: 300 },
  { band: 'stale', below: Number.POSITIVE_INFINITY },
];

function bandOf(drift) {
  return DRIFT_BANDS.find((entry) => drift < entry.below).band;
}

/**
 * Attach the clock reading to an entry.
 *
 * μ is a ruler: `muProcessed` is when this was last looked at, `muNow` is the time now, and the difference is how
 * far it has travelled since. Boundaries get no band because a constraint does not become less true with age — it
 * ends by being contested, not by being old.
 */
function withClock(entry, now) {
  const processed = entry.muProcessed ?? entry.muBorn ?? now;
  const drift = Math.max(0, Number(now) - Number(processed));
  return {
    ...entry,
    muProcessed: processed,
    muNow: now,
    drift,
    band: entry.class === 'boundary' ? null : bandOf(drift),
  };
}

function renderGraduate(value) {
  const proposal = value?.proposal ?? {};
  const span = value?.span ?? {};
  const lines = [
    `proposal recorded for ${proposal.memoryId}@${proposal.revision} · state ${proposal.state}`,
    `evidence: ${span.sessions ?? 0} session(s) across ${span.workspaces ?? 0} workspace(s)`,
  ];
  if (span.recommendGlobal === true) lines.push('this entry also looks global by the same evidence');
  lines.push('', 'proposed text:', ...String(proposal.text ?? '').split('\n').map((line) => `  ${line}`));
  const redacted = Array.isArray(value?.redactions) ? value.redactions.filter((type) => typeof type === 'string' && type.length > 0) : [];
  if (redacted.length > 0) lines.push('', 'note: a credential-like string was redacted before storage');
  lines.push('', 'nothing has been written to AGENTS.md; a person approves that, because the file loads every turn.');
  return lines.join('\n');
}


function renderRecall(value) {
  // Three numbers, not one: how many matched, how many are shown, and whether that is everything. A single count that always
  // equals the visible rows cannot tell "there is nothing" from "the window filled".
  const returned = Number(value.returned ?? value.total);
  // An answer about the past must say so; otherwise it reads as the present.
  const asOfNote = Number.isFinite(value.asOf) ? ` as of ${new Date(value.asOf).toISOString()}` : '';
  // Two different truncations. "N matched, M shown" means there are more results than the groups display; "search window
  // partial" means the search itself could only count part of what matched (its window filled, or the full-text index
  // matched more than admission let through) even though everything it counted is shown. Saying "Showing 1 of 1" for the
  // second case reads like a complete answer, so it gets its own wording (8.6.12).
  const short = returned < Number(value.total ?? 0);
  const partialOnly = !short && value.partial === true;
  const head = value.total === 0
    // 8.6.171 (round 220): the echoed query is a single-line label too; a newline inside the query text used to
    // split the header and could forge a following line in the recall text. Fold it like every other label.
    ? `nothing remembered for "${renderLine(value.query)}" (clock ${value.now.toFixed(1)})`
    : short
      ? `clock ${value.now.toFixed(1)}${asOfNote} · ${value.total} matched, ${returned} shown`
      : `clock ${value.now.toFixed(1)}${asOfNote} · ${value.total} entr${value.total === 1 ? 'y' : 'ies'}${partialOnly ? ' · search window partial' : ''}`;
  const lines = [head];

  const sections = [
    ['procedure', 'procedures — steps that work'],
    ['boundary', 'boundaries — constraints that apply'],
    ['episode', 'episodes — what happened'],
  ];
  for (const [key, title] of sections) {
    const list = value.groups?.[key] ?? [];
    if (list.length === 0) continue;
    lines.push('', title);
    for (const entry of list) {
      const clock = entry.band === null
        ? `· drift ${entry.drift.toFixed(0)} (boundaries do not age)`
        : `· drift ${entry.drift.toFixed(0)} ${entry.band}`;
      // Two clocks, and the reader should see both.
      //
      // μ is the internal measurement — how far the entry has moved since anyone looked at it — and it is what every
      // decision in the store consults. The wall-clock instant beside it is the external frame: it is the only thing
      // that lets a model make sense of "as we discussed just now" or "last week", because a relative unit cannot
      // answer a question phrased against a calendar. It is an observation and nothing reads it to decide anything.
      const observed = formatDate(entry.recordedAt ?? entry.createdAt, true);
      // Size against the allowance the axis gives this entry. A memory that is over its line says so where it is read, because that
      // is the moment when compressing it is still cheap.
      const overMark = entry.over === 'hard' ? ' · OVER (hard)' : entry.over === 'suggested' ? ' · over' : '';
      const size = Number.isFinite(entry.bytes) && Number.isFinite(entry.suggested)
        ? ` · ${entry.bytes}B ≤${entry.suggested}B${overMark}`
        : '';
      // In an as-of view a historical revision is normally closed by the edit that superseded it later. Printing plain
      // "superseded" there would read as "not valid then", the opposite of what the temporal answer says; mark that it
      // was superseded later. Outside an as-of view the stored status is shown unchanged.
      const statusText =
        Number.isFinite(value.asOf) && (entry.status === 'superseded' || entry.status === 'deleted')
          ? `${entry.status} later`
          : entry.status;
      lines.push(`  ${entry.id} · ${statusText} ${clock} · saved ${observed}${size}`);
      lines.push(`    ${renderLine(entry.title)}`);
      // 8.6.90: a recalled hit can carry flags too. Withheld rows only appear when the caller asked for them
      // (includeQuarantined) — they must not then look like ordinary hits — and a redacted hit's body alone does not
      // say that a credential was removed. Clean hits (the overwhelming majority) are unchanged.
      const hitFlags = Array.isArray(entry.flags) ? entry.flags.filter((flag) => typeof flag === 'string') : [];
      if (hitFlags.includes('secret-redacted')) lines.push('    note: a credential-like string was redacted before storage');
      const hitWithheld = hitFlags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
      if (hitWithheld.length > 0) {
        lines.push(`    withheld (${hitWithheld.join(', ')}) — the safety gate keeps this out of recall, search and injection; a person can release it from quarantine (dsh-loci review · panel Archive → Quarantined)`);
      }
      if (key === 'procedure' && entry.goal) lines.push(`    goal: ${renderLine(entry.goal)}`);
      // Always show a boundary's strength in recall (hard too): the default hard rule and a relaxed soft/advisory
      // rule read differently, and a reader should never have to remember that "no line" meant "hard".
      if (key === 'boundary') lines.push(`    strength: ${entry.strength ?? 'hard'}`);
      // Boundary-algebra v0 fields must be visible wherever a boundary is read, not only in loci_get: explicit
      // exceptions and lineage (e.g. derivedFromBoundary from relax/tighten) change how the rule applies.
      if (key === 'boundary' && Array.isArray(entry.exceptions) && entry.exceptions.length > 0) {
        lines.push(`    exceptions: ${entry.exceptions.map((item) => renderLine(item)).join('; ')}`);
      }
      if (key === 'boundary' && entry.lineage && typeof entry.lineage === 'object' && Object.keys(entry.lineage).length > 0) {
        lines.push(`    lineage: ${renderSafe(JSON.stringify(entry.lineage).slice(0, 200))}`);
      }
      if (key === 'procedure' && entry.outcomeKey) lines.push(`    outcome: ${renderLine(entry.outcomeKey)}`);
      // A procedure that has live siblings under the same goal says so in one line (8.6.26; wording shared with the MCP
      // search renderer through formatProcedureBranchHint). The full branch list (when/outcome/title of each sibling)
      // stays behind loci_get <id>, exactly the block 8.6.24 added there.
      const branchHint = key === 'procedure' ? formatProcedureBranchHint(entry.procedureBranches, entry.id) : null;
      if (branchHint !== null) lines.push(`    ${renderSafe(branchHint)}`);
      if (entry.whenCondition) lines.push(`    when: ${renderLine(entry.whenCondition)}`);
      // The stale-fields hint and the loci_revise description both promise recall shows an episode's structured
      // shape beside its body, but only `when` was printed. Show attempt / next / outcome as loci_get does.
      if (key === 'episode') {
        if (entry.attempt) lines.push(`    attempt: ${renderLine(entry.attempt)}`);
        if (entry.next) lines.push(`    next: ${renderLine(entry.next)}`);
        if (entry.outcome) lines.push(`    outcome: ${renderLine(entry.outcome)}`);
      }
      const body = String(entry.body ?? '').replace(/\n{2,}/g, '\n').trim();
      for (const line of body.split('\n')) lines.push(`    ${line}`);
      if (Array.isArray(entry.steps) && entry.steps.length > 0) {
        entry.steps.forEach((step, index) => lines.push(`    ${index + 1}. ${renderLine(step)}`));
      }
      // verifyCmd is stored and rendered, never executed (RFC §8.2). Say so explicitly so a reader cannot mistake
      // "a command exists" for "it was re-run and passed".
      if (entry.verifyCmd) lines.push(`    verify (not run yet): ${renderLine(entry.verifyCmd)}`);
      // Where it came from. Rendered because it is the part a reader uses to judge applicability: an entry from
      // another project, another device or another session is not noise to be filtered out, it is information that
      // may or may not apply — and only this line lets the reader tell which.
      const origin = renderOrigin(entry);
      if (origin !== '') lines.push(`    from: ${origin}`);
    }
  }
  // Never let a bounded window look like a complete answer. Recall has no cursor, so the way to see more is a narrower
  // question or a bigger per-group limit — saying that is more useful than leaving the caller to guess.
  if (short) {
    lines.push(
      '',
      `Showing ${returned} of ${value.total}. Recall does not paginate: narrow the query, or raise the per-group limit (max 20).`,
    );
  } else if (partialOnly) {
    lines.push(
      '',
      `The search window was partial: more entries may match than the ${value.total} counted. Recall does not paginate: narrow the query, or raise the per-group limit (max 20).`,
    );
  }

  // What the library withheld, said out loud.
  //
  // The gate removes entries before ranking, so a thin or empty result is ambiguous: nothing in scope, or entries the
  // gate is holding back. `withheld` counts withheld entries under the recall's structured filters (scope / class /
  // as-of), not query matches. Only this line surfaces that, and a reader must not be left guessing about it.
  if (Number(value.withheld) > 0) {
    lines.push('', `${value.withheld} entr${value.withheld === 1 ? 'y' : 'ies'} withheld as instruction-shaped — pass includeQuarantined to see them`);
  }
  if (value.note) lines.push('', value.note);
  // The reconcile line must be rendered, not merely returned.
  //
  // It was added to the structured value and the protocol block was written to say "the tool's result lists the
  // actions" — but the renderer never printed it, so the model could not see the very thing the protocol pointed at.
  // A field that exists only in JSON a model does not read is not a feature.
  if (value.reconcile) lines.push('', `next: ${value.reconcile}`);
  return lines.join('\n');
}

/**
 * Truthful notices about the stored entry's gate flags, in the host write reply's wording. 8.6.180 (round 229):
 * shared by renderWrite and renderRevise — a revise can rewrite a boundary/episode into instruction-shaped text
 * (withheld from recall/search/injection while the lifecycle status stays active) or introduce a credential-like
 * string that the store redacts before storage; the revise reply said nothing about either. Clean entries get none.
 */
function writeFlagNotices(entry) {
  const notices = [];
  const withheld = (entry.flags ?? []).filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
  if (withheld.length > 0) {
    notices.push(`status: withheld (${withheld.join(', ')}) — recall will not return this until a person releases it from quarantine in Memory → Archive`);
  }
  if (entry.flags?.includes('secret-redacted')) notices.push('a credential-like string was redacted before storage');
  return notices;
}

function renderRevise(value) {
  const entry = value.entry ?? {};
  const head = `${value.action} · ${entry.id}@${entry.revision} · ${entry.status}`;
  const lines = [head];
  if (value.changed === false) {
    lines.push('nothing changed; the entry was looked at and the clock reading for it was reset');
  }
  const size = value.size;
  if (size !== undefined && size !== null && Number.isFinite(size.after)) {
    const before = Number.isFinite(size.before) ? `${size.before}B → ` : '';
    const verdict = size.over === 'hard' ? 'still over the hard line' : size.over === 'suggested' ? 'still over the suggested size' : 'within the allowance';
    lines.push(`size: ${before}${size.after}B · allowed ${size.suggested}B (hard ${size.hard}B) · ${verdict}`);
  }
  if (value.contest !== undefined && value.contest !== null) {
    lines.push(`doubt recorded: ${value.contest.kind ?? 'unspecified'} — a person decides, the entry is unchanged`);
  }
  if (Array.isArray(value.merged) && value.merged.length > 0) {
    lines.push(`folded in: ${value.merged.join(', ')} (kept as superseded, not deleted)`);
  }
  if (Array.isArray(value.fieldsUpdated) && value.fieldsUpdated.length > 0) {
    lines.push(`updated fields: ${value.fieldsUpdated.join(', ')}`);
  }
  // 8.6.177 (round 226): when exceptions were touched, say what is stored now. The rewrite is normalised (trimmed,
  // de-duplicated, one line per item), so "updated fields: exceptions" alone never told the model the accepted list
  // or that clearing left none. Fold each stored item like every other single-line label.
  if (Array.isArray(value.fieldsUpdated) && value.fieldsUpdated.includes('exceptions') && entry.class === 'boundary' && Array.isArray(entry.exceptions)) {
    lines.push(entry.exceptions.length > 0 ? `exceptions: ${entry.exceptions.map((item) => renderLine(item)).join('; ')}` : 'exceptions: (none)');
  }
  // 8.6.180 (round 229): a rewrite can change what the safety gate thinks of the entry; say what is true of the stored
  // entry now, in the same wording as loci_record's write reply. Clean revisions (including one that clears a gate
  // flag) add nothing, so their output is unchanged.
  lines.push(...writeFlagNotices(entry));
  if (typeof value.fieldsHint === 'string' && value.fieldsHint.length > 0) {
    lines.push(value.fieldsHint);
  }
  // 8.6.255 (round 310): a merge records the caller's declared change on its lineage, but compositeInheritance keeps
  // every parent's title as an alias and every parent's evidence (derivedFrom) — so telling the model "the old wording
  // was not inherited" for action=merge contradicted the "still findable as:" line right below it. The notice is only
  // true of rewrites (modify/compress/prune/generalize), which drop the old aliases and evidence on claim/reversal.
  if (value.action !== 'merge' && entry.lineage?.change && entry.lineage.change !== 'wording') {
    lines.push(`change kind: ${entry.lineage.change} — the old wording was not inherited, because it no longer describes this`);
  }
  if (Array.isArray(entry.aliases) && entry.aliases.length > 0) {
    // 8.6.171 (round 220): aliases are user-supplied strings (strList only trims; mergeAliases keeps newlines/tabs),
    // so the feedback label must fold each one or an alias can split the line and forge a following line.
    lines.push(`still findable as: ${entry.aliases.slice(0, 6).map((alias) => renderLine(alias)).join(', ')}`);
  }
  return lines.join('\n');
}

function renderWrite(value) {
  if (value?.entry === null || value?.entry === undefined) {
    const duplicates = (value?.possibleDuplicates ?? []).map((hit) => `${hit.id} (${hit.similarity})`).join(', ');
    return [`nothing written; possible duplicates: ${duplicates || 'none'}`, ...(value?.warnings ?? [])].join('\n');
  }
  const entry = value.entry;
  const lines = [
    // 8.6.171 (round 220): scopeLabel is stored as given (Store.write keeps it raw; an entry imported from another
    // writer or resolved from an unusual working-directory name can carry whitespace); fold it like the other labels.
    `saved ${entry.id}@${entry.revision} · ${entry.status} · ${entry.class} · ${entry.scope}:${renderLine(entry.scopeLabel)}`,
  ];
  if (Array.isArray(value.merged) && value.merged.length > 0) {
    lines.push(
      `merged ${value.merged.join(', ')} into ${entry.id}; the sources are superseded and no longer injected, and their history stays readable`,
    );
  }
  const budget = value.budget;
  if (budget !== undefined && budget !== null && Number.isFinite(budget.bytes)) {
    const mark = budget.over === 'hard' ? ' — OVER the hard line; compress before relying on it' : budget.over === 'suggested' ? ' — over the suggested size' : '';
    lines.push(`${budget.bytes}B of ${budget.suggested}B allowed at the entrance (hard ${budget.hard}B)${mark}`);
  }
  if (value.deduplicated === true) lines.push('an identical entry already existed; returned it unchanged');
  if (value.updated === true) lines.push(`new revision; revision ${entry.revision - 1} is closed but still readable`);
  // 8.6.177 (round 226): the save line alone gave no confirmation of the stored exceptions list. Echo it for a boundary
  // that carries exceptions (folded single-line labels, same form as loci_get); boundaries without any stay unchanged.
  if (entry.class === 'boundary' && Array.isArray(entry.exceptions) && entry.exceptions.length > 0) {
    lines.push(`exceptions: ${entry.exceptions.map((item) => renderLine(item)).join('; ')}`);
  }
  // There is no approval step: an entry with evidence is live the moment it is written. What can still be true is that the
  // library withheld it, which is a flag rather than a status — and saying so is the difference between "it did not stick"
  // and "it stuck and is being kept away from you". Shared wording with renderRevise (8.6.180, round 229).
  lines.push(...writeFlagNotices(entry));
  for (const warning of value.warnings ?? []) lines.push(`warning: ${warning}`);
  for (const hit of value.possibleDuplicates ?? []) {
    lines.push(`possible duplicate: ${hit.id} · ${renderSafe(indexTitle(hit.title, 80))}`);
  }
  // The store's own observations, after the facts about this write. They are information, not instructions:
  // phrased as what is true, so a model can act on it without being told what to think.
  for (const note of value.feedback ?? []) lines.push(`note: ${note}`);
  return lines.join('\n');
}

/**
 * Render a search result.
 *
 * The three-way contract matters more than the formatting: a caller must be able
 * to tell **found**, **nothing matched**, and **the search failed** apart without
 * guessing. Reporting an empty result as a failure teaches the model to retry
 * forever; reporting a failure as "nothing found" teaches it to invent.
 */
function renderSearch(value) {
  if (value?.error !== undefined) {
    return `search failed: ${value.error}\nNothing was returned, so do not conclude the memory is empty.`;
  }
  const lines = [
    `total=${value.total} returned=${value.returned} hasMore=${value.hasMore}${value.cursor ? ` cursor=${value.cursor}` : ''}`,
  ];
  if (value.hits.length === 0) {
    lines.push(
      value.total > 0
        ? `No rows on this page, but ${value.total} entries match — continue with the cursor.`
        : 'No relevant memory found for this query.',
    );
    return lines.join('\n');
  }
  value.hits.forEach((hit, index) => {
    lines.push(`${index + 1}. ${renderEntryLine(hit)} [${hit.channels.join(',')}]`);
    const snippet = String(hit.snippet ?? '').trim();
    if (snippet.length > 0) lines.push(`   ${renderSafe(snippet.replace(/\s+/g, ' ')).slice(0, 400)}`);
  });
  if (value.hasMore) lines.push('next page: call loci_recall again with the cursor above');
  // Never let a bounded window look like a complete answer.
  if (value.partial === true) {
    lines.push(
      `note: more than ${value.returned} entries match; the ranking covers a bounded window, so narrow the query (or add tags/kinds) to see the rest reliably`,
    );
  }
  return lines.join('\n');
}

function renderGet(value) {
  const entry = value?.entry;
  if (entry === undefined) {
    if (Number.isFinite(value?.asOf)) {
      return `No revision of this memory was current at ${new Date(value.asOf).toISOString()} — it may have been written later, been deleted since, or the id was mistyped; use loci_recall with asOf to see what was current then.`;
    }
    return 'No memory with that id. It may have been purged, or the id was mistyped — use loci_recall to find it.';
  }
  // In an as-of view the stored status describes the present lifecycle (a revision closed by a later edit keeps
  // `superseded` forever). Printing plain "superseded" would read as "not current then", the opposite of what the
  // temporal answer says; mark that it changed later, exactly as recall's as-of view does.
  const historical = Number.isFinite(value?.asOf);
  const statusText = historical && (entry.status === 'superseded' || entry.status === 'deleted') ? `${entry.status} later` : entry.status;
  const lines = [
    `${entry.id}@${entry.revision} · ${entry.class} · ${statusText} · ${entry.scope}:${renderLine(entry.scopeLabel)}${historical ? ` · as of ${new Date(value.asOf).toISOString()}` : ''}`,
    `title: ${renderLine(entry.title)}`,
    // The external frame, offered as context. A person's "yesterday" and a model's μ distance are different units, and
    // this line is the only bridge between them. It is an observation: no decision in the store reads it.
    `saved: ${formatDate(entry.recordedAt ?? entry.createdAt, true)}`,
    `valid: ${formatDate(entry.validFrom)} → ${entry.validTo === null ? 'now' : formatDate(entry.validTo)}`,
  ];
  // 8.6.93: archived (set aside) is a lifecycle state of its own — `status` stays `active` and the entry is excluded
  // from recall, search and injection. A model reading it by id must be told it is set aside (CLI `show` prints an
  // `archived:` line since the operator view existed; the host and MCP loci_get did not).
  if (entry.archivedAt !== null && entry.archivedAt !== undefined) {
    lines.push(`archived: ${formatDate(entry.archivedAt, true)} — set aside: recall, search and injection skip it until a person restores it (panel Memory → Archive · POST /api/loci/archive · dsh-loci restore <id>)`);
  }
  // Where it came from, in the same form recall prints it: readable labels with the session and workspace node ids
  // bracketed so a reader can judge applicability here and narrow with within / excluding there.
  const origin = renderOrigin(entry);
  if (origin !== '') lines.push(`from: ${origin}`);
  if (entry.pinned) lines.push('pinned');
  // 8.6.90: flags are part of reading an entry correctly. The quarantine gate is a flag, not a status — a withheld
  // entry stays `active`, so without this a model reading it by id (or getting it back from a recall that asked for
  // includeQuarantined) saw it rendered exactly like an ordinary memory. Same lines the operator CLI `show` prints
  // (8.6.86/8.6.87): the stored flags, the redaction note, and the withheld warning naming the human release doors.
  const entryFlags = Array.isArray(entry.flags) ? entry.flags.filter((flag) => typeof flag === 'string' && flag.length > 0).map((flag) => renderSafe(flag.replace(/\s+/g, ' ').trim())) : [];
  if (entryFlags.length > 0) lines.push(`flags: ${entryFlags.join(', ')}`);
  if (entryFlags.includes('secret-redacted')) lines.push('note: a credential-like string was redacted before storage');
  const withheldFlags = entryFlags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
  if (withheldFlags.length > 0) {
    lines.push(`withheld (${withheldFlags.join(', ')}) — the safety gate keeps this out of recall, search and injection; a person can release it from quarantine (dsh-loci review · panel Archive → Quarantined)`);
  }
  // 8.6.57 (round 100, reviewer-r95 NOTE-1): tags are model-visible text too; escape them like title/body/source.
  // 8.6.58 (round 101, reviewer-r96 NOTE-4): flatten whitespace at render as well, so a newline in a tag stored
  // before 8.6.58 still cannot split the `tags:` line or forge a following `source:` line.
  // 8.6.59 (round 102, reviewer-r97 NOTE-4): trim after flattening too, so a legacy tag with leading/trailing spaces
  // renders as a clean single line.
  if (entry.tags.length > 0) lines.push(`tags: ${entry.tags.map((tag) => renderSafe(String(tag).replace(/\s+/g, ' ').trim())).join(', ')}`);
  // A citation is only useful if the reader can see it next to the claim.
  if (typeof entry.sourceRef === 'string' && entry.sourceRef.length > 0) {
    lines.push(`source: ${renderLine(entry.sourceRef)}`);
  }
  lines.push('', renderSafe(entry.body));
  // A lesson reads as four labelled lines rather than one paragraph: the problem, the
  // remedy, the consequence, and the situation it was written for.
  for (const [label, value] of [
    ['attempt', entry.attempt],
    ['next', entry.next],
    ['outcome', entry.outcome],
    ['when', entry.whenCondition],
  ]) {
    if (typeof value === 'string' && value.length > 0) lines.push(`${label}: ${renderLine(value)}`);
  }
  // Class-specific shape that used to be visible only in recall/detail panels, not in loci_get: procedures carry
  // their goal / observable outcome / ordered steps / verify command (never executed — labelled "not run yet"), and
  // boundaries carry strength, explicit exceptions and lineage written by boundary-algebra operations (v0.2).
  if (entry.class === 'procedure') {
    if (typeof entry.goal === 'string' && entry.goal.length > 0) lines.push(`goal: ${renderLine(entry.goal)}`);
    if (typeof entry.outcomeKey === 'string' && entry.outcomeKey.length > 0) lines.push(`outcome: ${renderLine(entry.outcomeKey)}`);
    if (Array.isArray(entry.steps) && entry.steps.length > 0) {
      entry.steps.forEach((step, index) => lines.push(`step ${index + 1}: ${renderLine(step)}`));
    }
    if (typeof entry.verifyCmd === 'string' && entry.verifyCmd.length > 0) lines.push(`verify (not run yet): ${renderLine(entry.verifyCmd)}`);
    const branchLines = formatProcedureBranchLines(value?.procedureBranches, renderSafe);
    if (branchLines.length > 0) lines.push(...branchLines);
  }
  if (entry.class === 'boundary') {
    lines.push(`strength: ${entry.strength ?? 'hard'}`);
    if (Array.isArray(entry.exceptions) && entry.exceptions.length > 0) {
      lines.push(`exceptions: ${entry.exceptions.map((item) => renderLine(item)).join('; ')}`);
    }
    if (entry.lineage && typeof entry.lineage === 'object' && Object.keys(entry.lineage).length > 0) {
      lines.push(`lineage: ${renderSafe(JSON.stringify(entry.lineage).slice(0, 300))}`);
    }
  }
  const quote = entry.evidence?.quote;
  if (typeof quote === 'string' && quote.length > 0) {
    // 8.6.170 (round 219): the evidence quote is a single-line block label too; a stored newline used to split it
    // and could forge a following line (the markdown export already folds newlines to spaces). renderLine keeps
    // renderSafe's escaping last, so markup / brace guards survive the folding; the body block above stays multi-line.
    // 8.6.176 (round 225): the trailing session label is a single-line label too. Store.write keeps sourceSession as
    // supplied (imports / API / legacy rows), so a newline there split the evidence line and could forge a next line.
    lines.push('', `evidence: “${renderLine(quote)}”${entry.sourceSession ? ` (session ${renderLine(entry.sourceSession)})` : ''}`);
  }
  const history = Array.isArray(value.history) ? value.history : [];
  if (history.length > 1) {
    lines.push('', `history: ${history.length} revisions`);
    for (const revision of history) {
      lines.push(
        `- r${revision.revision} ${revision.status} ${formatDate(revision.validFrom)}→${revision.validTo === null ? 'now' : formatDate(revision.validTo)}${revision.supersededBy ? ` → ${revision.supersededBy}` : ''}`,
      );
    }
  }
  return lines.join('\n');
}

/**
 * Render the answer-quality comparison.
 *
 * The headline is the with/without difference, because that is the product claim. Cost sits beside it so
 * a gain can never be reported without its price, and the controls sit below because a model that scores
 * well by inventing answers is worse than one that abstains.
 */
function renderAnswerEval(value) {
  if (value?.error !== undefined) return `answer eval unavailable: ${value.error}`;
  if (value?.dryRun === true) return `answer eval dry run: seeded ${value.questions} fixture entr${value.questions === 1 ? 'y' : 'ies'}, no model calls made`;
  const line = (label, tally, bytesValue) =>
    `${label}: correct ${tally.correct ?? 0} · wrong ${tally.wrong ?? 0}${tally.invented ? ` · invented ${tally.invented}` : ''}${tally.abstained ? ` · abstained ${tally.abstained}` : ''} · ${bytesValue} B`;
  // Measured tokens when the adapter sent a usage chunk; an estimate when it did not — and the line says
  // which, because an estimate presented as a measurement is a fabricated number. A condition whose calls
  // reported no usage is named as unreported rather than printed as zero: "0 in / 0 out" would read as
  // "free", which is the opposite of what a missing number means.
  const measured = value.cost.measured ?? {};
  const tokensFor = (reported, input, output, answered, estimate) =>
    reported === 0
      ? `not reported (${answered} call${answered === 1 ? '' : 's'}, ~${estimate} est.)`
      : `${input} in / ${output} out${reported < answered ? ` (${answered - reported} unreported)` : ''}`;
  const costLine =
    (measured.answered ?? 0) > 0
      ? `tokens: with memory ${tokensFor(measured.reportedWith ?? 0, measured.inputWith ?? 0, measured.outputWith ?? 0, measured.answered ?? 0, value.cost.estimatedTokensWith)} · ` +
        `without ${tokensFor(measured.reportedWithout ?? 0, measured.inputWithout ?? 0, measured.outputWithout ?? 0, measured.answered ?? 0, value.cost.estimatedTokensWithout)}`
      : `tokens: nothing scored, so no usage was collected`;
  const lines = [
    `questions ${value.questions}${value.incomplete > 0 ? ` · ${value.incomplete} incomplete (bounded by the per-call timeout, excluded from the score)` : ''}`,
    line('without memory', value.withoutMemory, value.cost.promptBytesWithout),
    line('with memory   ', value.withMemory, value.cost.promptBytesWith),
    `cost: +${value.cost.promptBytesWith - value.cost.promptBytesWithout} B of prompt for the memory block`,
    costLine,
    `controls (no stored fact): invented ${value.controls.invented ?? 0} · abstained ${value.controls.abstained ?? 0}`,
  ];
  for (const row of value.results ?? []) {
    if (row.incomplete !== undefined) {
      lines.push(`  —  incomplete: ${row.incomplete}  ${row.question}`);
      continue;
    }
    lines.push(`  ${row.without.verdict} → ${row.withMemory.verdict}  ${row.question}`);
  }
  for (const control of value.controlResults ?? []) {
    lines.push(`  control ${control.verdict}  ${control.question}`);
  }
  if (value.questions === 0) {
    lines.push('note: nothing was scored — every call hit its timeout. The model route may be saturated; retry with fewer questions.');
  }
  if ((value.controls.invented ?? 0) > 0) {
    lines.push('note: the model answered a question with no stored fact — check the control answers above before trusting the score');
  }
  return lines.join('\n');
}

export { MemoryNotFoundError, MemoryRejectedError, RevisionConflictError };

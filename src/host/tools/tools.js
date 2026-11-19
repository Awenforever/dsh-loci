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
import { resolveChain } from '../provenance.js';
import { search } from '../store/search.js';
import { indexTitle, renderSafe } from '../inject/sanitize.js';
import { MemoryNotFoundError, MemoryRejectedError, RevisionConflictError } from '../store/store.js';
import { formatDate } from '../inject/index-section.js';
import { runAnswerEval } from './answer-eval.js';
import { writeFeedback } from './write-feedback.js';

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
  const parsed = typeof value === 'number' ? value : Number(value);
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

function execContext(exec) {
  const session = exec?.agent?.session;
  const sessionId = session?.id;
  const cwd = session?.header?.cwd;
  return {
    sessionId,
    cwd,
    scopes: resolveScopes({ sessionId, cwd }),
    header: session?.header,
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
  });
  return { path: chain.path, nodeId: chain.nodeId, provenance: chain.chain };
}

/** Compact one entry for a tool result. */
function renderEntryLine(hit) {
  return `${hit.id} · ${hit.kind} · ${formatDate(hit.validFrom)} · ${renderSafe(indexTitle(hit.title, 100))}`;
}

/**
 * Build the tool definitions.
 * @param deps - `store`, `config` (reader), `log`, `capture`.
 * @returns the five definitions.
 */
export function createTools(deps) {
  const { store, config, log, capture } = deps;

  const write = {
    name: 'loci_write',
    description:
      'Save one durable fact, convention, decision, or lesson to long-term memory, or revise an existing entry. ' +
      'Use it when the user states a lasting rule ("always", "never", "we agreed"), corrects something you will need next session, ' +
      'or when you find a non-obvious pitfall worth not repeating. Do not save progress, temporary state, or secrets. ' +
      '`evidenceQuote` must be a verbatim quote from this conversation: without it the entry is stored as unverified and is not injected.',
    parameters: {
      type: 'object',
      properties: {
        op: {
          type: 'string',
          enum: ['create', 'update', 'merge', 'pin', 'unpin', 'restore'],
          description:
            'create (default) saves a new entry; update revises by id and returns the entry to review unless the text is unchanged; merge folds duplicate ids into one target (the sources are superseded, not deleted); pin/unpin/restore manage an existing id. Trust is never set here — only a person can verify or dispute.',
        },
        id: { type: 'string', description: 'Target memory id for update/pin/unpin/restore.' },
        expectedRevision: { type: 'integer', description: 'Optimistic lock for update; mismatch returns the current revision.' },
        kind: { type: 'string', enum: KINDS, description: 'semantic (fact), procedural (how-to), rule (hard constraint), episodic (event), working (this session only).' },
        scope: { type: 'string', enum: SCOPES, description: 'Default workspace. Use global only for user-wide preferences.' },
        title: { type: 'string', description: 'One line, self-contained: what a future session must know.' },
        body: { type: 'string', description: 'The fact plus why it matters, and the exact command or path when relevant.' },
        tags: { type: 'array', items: { type: 'string' } },
        entities: { type: 'array', items: { type: 'string' }, description: 'Projects, hosts, files, tools this fact is about.' },
        evidenceQuote: { type: 'string', description: 'Verbatim quote from the user that supports this entry.' },
        sourceRef: {
          type: 'string',
          description: 'Where this fact lives in the repository, e.g. "src/host/store.js:120". Shown by loci_get so a reader can check it.',
        },
        pattern: {
          type: 'string',
          description: 'For kind "procedural": the reusable shape of the problem, e.g. "a script edits a file and the quoting silently mangles it".',
        },
        fix: {
          type: 'string',
          description: 'For kind "procedural": what actually worked, concretely enough to repeat.',
        },
        prevents: {
          type: 'string',
          description:
            'For kind "procedural": what breaks without this lesson. Shown on the index line, because a rule without its consequence gets ignored.',
        },
        whenCondition: {
          type: 'string',
          description:
            'The condition under which this statement is true, when it is not unconditionally true. ' +
            'Use it whenever the fact has a premise: "the VM is reachable as long as invictus is" is not ' +
            'a standing truth, it is a conditional one, and storing it without the condition invites the ' +
            'model to reason from it when the premise is false. Also used for a lesson\'s situation. ' +
            'Stored and shown with the entry; it does not by itself decide injection.',
        },
        relations: {
          type: 'array',
          description:
            'Other entries this one touches. "conflicts" records that they disagree and a person must decide; "extends" records that this adds to that and both still hold. Neither replaces the other entry the way an update does.',
          items: {
            type: 'object',
            properties: {
              id: { type: 'string' },
              relation: { type: 'string', enum: ['conflicts', 'extends'] },
            },
            required: ['id', 'relation'],
            additionalProperties: false,
          },
        },
        evidenceNote: { type: 'string' },
        validFrom: { type: 'string', description: 'ISO time the fact became true (default: now).' },
        ttlDays: { type: 'integer', description: 'Close the fact after N days (default: no expiry).' },
        pinned: { type: 'boolean' },
        applies: {
          type: 'string',
          enum: ['topic', 'always'],
          description:
            'Whether this applies to every task, or only when its subject comes up (default: topic). ' +
            'Ask one question: does the *thing this is about* appear in every task? ' +
            '"AGENTS.md keeps only pointers", "final acceptance needs a screenshot", "find the port by PID" ' +
            'are about how work is done, so they are always. "The grid card shows only flow deviation", ' +
            '"the position toggle icon must not be plain arrows" are about one screen, so they are topic. ' +
            'A hard constraint on one UI element is still topic — the constraint is firm, its subject is not ' +
            'always present. When unsure, choose topic: topic entries are still found by retrieval, while a ' +
            'wrong always costs every turn.',
        },
        importance: {
          type: 'integer',
          minimum: 1,
          maximum: 5,
          description:
            'Your own judgement of how much this matters — a guess you are allowed to be wrong about, and ' +
            'the system revises it later from what actually happens to the entry (how often it is ' +
            'corrected, whether it is ever withdrawn). Do not treat this as a precision instrument: an ' +
            'earlier design asked for "the cost of getting it wrong", which no one can know at write time, ' +
            'and every entry ended up at the default. ' +
            '5 = you would be surprised if it were not followed; 3 = useful; 1 = a note to self.',
        },
        sourceIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'For op:merge — entries to fold into id. They are marked superseded and stop being injected; their history stays readable.',
        },
        force: { type: 'boolean', description: 'Keep a near-duplicate instead of reporting it.' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderWrite(value) }],
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const context = execContext(exec);
      const op = oneOf(args, 'op', ['create', 'update', 'merge', 'pin', 'unpin', 'restore'], 'create');
      const id = str(args, 'id', { fallback: undefined });
      // Every id-addressed op has to respect the read set, not just the two literally named
      // get/forget. `update` moved a foreign entry into this session's scope, `pin` changed
      // how it sorts in another project's index, and `restore` could un-delete something a
      // different project had removed.
      const idScopeKeys = () => readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') });
      if (id !== undefined && op !== 'create') assertInScope(store, id, idScopeKeys(), `loci_write ${op}`);

      if (op === 'merge') {
        if (id === undefined) throw new Error('id is required for merge (the entry to keep)');
        const sourceIds = Array.isArray(args?.sourceIds) ? args.sourceIds.filter((value) => typeof value === 'string') : [];
        if (sourceIds.length === 0) throw new Error('sourceIds is required for merge (at least one id to fold in)');
        for (const sourceId of sourceIds) assertInScope(store, sourceId, idScopeKeys(), 'loci_write merge source');
        const result = store.merge({
          targetId: id,
          sourceIds,
          title: str(args, 'title', { fallback: undefined }),
          body: str(args, 'body', { fallback: undefined }),
          actor: 'tool',
          reason: 'merged duplicates',
        });
        return { op, entry: result.entry, merged: result.merged, warnings: [], possibleDuplicates: [] };
      }
      if (op === 'pin' || op === 'unpin') {
        if (id === undefined) throw new Error('id is required for pin/unpin');
        return { op, entry: store.setPinned(id, op === 'pin'), warnings: [], possibleDuplicates: [] };
      }
      if (op === 'restore') {
        if (id === undefined) throw new Error('id is required for restore');
        store.forget(id, { mode: 'restore', actor: 'user' });
        return { op, entry: store.get(id).entry, warnings: [], possibleDuplicates: [] };
      }

      // Where this write lands, when the model did not say. An explicit `scope` argument
      // wins; otherwise the boundary a person chose for this conversation; otherwise the
      // automatic rule, which is "the project if this directory really is inside one, else
      // this conversation". The old rule was always `workspace`, which merges every product
      // in a shared directory into one bucket.
      const override = store.getSessionScope(context.sessionId);
      const fallback = effectiveWriteScope(context.scopes, {
        override,
        configured: config('defaultScope'),
      });
      const scopeKind = oneOf(args, 'scope', SCOPES, fallback.scope);
      const selected = selectScope(context.scopes, scopeKind);
      const kind = oneOf(args, 'kind', KINDS, 'semantic');
      const title = str(args, 'title', { fallback: undefined });
      const body = str(args, 'body', { fallback: undefined });
      const evidenceQuote = str(args, 'evidenceQuote', { fallback: undefined });
      const tags = strList(args, 'tags', { maxItems: 16, maxChars: 48 });
      const entities = strList(args, 'entities', { maxItems: 32, maxChars: 64 });
      const ttlDays = int(args, 'ttlDays', { min: 1, max: 3650 });
      const validFromRaw = str(args, 'validFrom', { fallback: undefined });
      const validFrom = validFromRaw === undefined ? undefined : Date.parse(validFromRaw);
      if (validFromRaw !== undefined && Number.isNaN(validFrom)) throw new Error('validFrom must be an ISO timestamp');
      const now = Date.now();
      const lastUserSeq = capture?.lastUserSeq?.(context.sessionId);

      const base = {
        kind,
        scope: selected.scope,
        scopeKey: selected.key,
        scopeLabel: selected.label,
        tags,
        entities,
        sourceSession: context.sessionId ?? null,
        sourceEvent: Number.isSafeInteger(lastUserSeq) ? lastUserSeq : undefined,
        sourceRef: str(args, 'sourceRef', { fallback: undefined }),
        relations: Array.isArray(args?.relations) ? args.relations : undefined,
        pattern: str(args, 'pattern', { fallback: undefined }),
        fix: str(args, 'fix', { fallback: undefined }),
        prevents: str(args, 'prevents', { fallback: undefined }),
        whenCondition: str(args, 'whenCondition', { fallback: undefined }),
        // The two fields that decide whether this entry is shown every turn or found by retrieval.
        // `importance` had a column, a sort key and no caller for eleven releases; `applies` is new.
        applies: oneOf(args, 'applies', ['topic', 'always'], undefined),
        importance: Number.isInteger(args?.importance) ? args.importance : undefined,
        evidence: {
          ...(evidenceQuote === undefined ? {} : { quote: evidenceQuote }),
          ...(str(args, 'evidenceNote', { fallback: undefined }) === undefined
            ? {}
            : { note: str(args, 'evidenceNote', { fallback: undefined }) }),
          ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          ...(Number.isSafeInteger(lastUserSeq) ? { eventSeq: lastUserSeq } : {}),
        },
        validFrom,
        validTo: ttlDays === undefined ? undefined : now + ttlDays * DAY,
        pinned: bool(args, 'pinned', false),
        force: bool(args, 'force', false),
        trustSource: 'tool',
      };

      // Feedback rides on the write rather than living in a report, because a model does not go looking for
      // the health of its own memory — it reads tool results and nothing else. See
      // `docs/MEMORY-CONTRACT.md` §5 and `write-feedback.js`.
      const feedbackFor = () =>
        writeFeedback({
          store,
          sessionId: context.sessionId,
          scopeKeys: readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') }),
        });
      const withFeedback = (value) => {
        const notes = feedbackFor();
        return notes.length === 0 ? value : { ...value, feedback: notes };
      };

      if (op === 'update') {
        if (id === undefined) throw new Error('id is required for update');
        if (title === undefined || body === undefined) throw new Error('title and body are required for update');
        const result = store.update(id, {
          ...base,
          title,
          body,
          expectedRevision: int(args, 'expectedRevision', { min: 1 }),
        });
        return withFeedback({ op, ...result });
      }

      if (title === undefined || body === undefined) throw new Error('title and body are required');
      const result = store.write({ ...base, op: 'create', title, body });
      return withFeedback({ op: 'create', ...result });
    },
  };

  const searchTool = {
    name: 'loci_search',
    description:
      'Find saved memory by meaning and keywords. Hybrid: CJK bigram full-text, entity match, optional vectors, fused and ranked. ' +
      'Returns `total` and a `cursor`: page with the cursor when `hasMore` is true — never assume the first page is everything. ' +
      'To list everything, set limit:50 and keep calling with the returned cursor until hasMore is false. ' +
      'Omit `query` entirely to list the newest entries — that is how you answer "what do you remember?". ' +
      'Use this before asking the user to repeat a convention, and after `loci_get` to see related facts.',
    parameters: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description:
            'What to look for. Chinese and English are both fine; short Chinese queries match substrings. Omit to list the newest entries.',
        },
        scope: { type: 'string', enum: SCOPES, description: 'Restrict to one scope. Omit to search session+workspace+project(+global).' },
        kinds: { type: 'array', items: { type: 'string', enum: KINDS } },
        tags: { type: 'array', items: { type: 'string' }, description: 'Require every listed tag.' },
        status: { type: 'string', enum: ['verified', 'any'], description: 'Default verified. `any` also returns pending and disputed entries.' },
        asOf: { type: 'string', description: 'ISO time: search what was true then (historical).' },
        limit: { type: 'integer', description: 'Page size, 1..50 (default from settings).' },
        cursor: { type: 'string', description: 'Opaque cursor from a previous page.' },
        detail: { type: 'string', enum: ['snippet', 'overview', 'full'], description: 'Body detail: snippet (default), overview, full.' },
        includeGlobal: { type: 'boolean', description: 'Include global-scope memories (default true).' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderSearch(value) }],
    },
    timeoutMs: 15_000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const context = execContext(exec);
      const query = str(args, 'query', { fallback: '', maxChars: 500 });
      const scopeKind = oneOf(args, 'scope', SCOPES, undefined);
      const includeGlobal = bool(args, 'includeGlobal', config('includeGlobal'));
      const status = oneOf(args, 'status', ['verified', 'any'], 'verified');
      const asOfRaw = str(args, 'asOf', { fallback: undefined });
      const asOf = asOfRaw === undefined ? undefined : Date.parse(asOfRaw);
      if (asOfRaw !== undefined && Number.isNaN(asOf)) throw new Error('asOf must be an ISO timestamp');
      const limit = int(args, 'limit', {
        min: 1,
        max: Math.max(1, Math.min(50, config('searchLimitMax'))),
        fallback: Math.max(1, Math.min(50, config('searchLimitDefault'))),
      });
      const scopeKeys = readScopeKeys(context.scopes, { scope: scopeKind, includeGlobal });
      const result = await search(store, {
        query,
        scopeKeys,
        statuses: status === 'any' ? ['verified', 'candidate', 'disputed'] : ['verified'],
        kinds: strList(args, 'kinds', { maxItems: 5, maxChars: 20 }),
        tags: strList(args, 'tags', { maxItems: 8, maxChars: 48 }),
        asOf,
        limit,
        cursor: str(args, 'cursor', { fallback: undefined }),
        detail: oneOf(args, 'detail', ['snippet', 'overview', 'full'], 'snippet'),
        sessionId: context.sessionId,
        scopeKey: context.scopes.workspace,
        channel: store.embedding,
        now: Date.now(),
      });
      return result;
    },
  };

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
      'Look up what is remembered about a topic before acting. Returns three groups in order of usability: ' +
      'procedures (steps that work), boundaries (constraints that apply), episodes (what happened). ' +
      'Every entry shows muProcessed / muNow / drift, so you can see how long it has been since it was last looked at ' +
      '— a large drift on a stale-looking entry is worth checking with loci_get before relying on it. ' +
      'Omit `query` to list what needs attention: entries with the largest drift and any pending challenges. ' +
      'Narrow with scope/class/facet and call again rather than expecting one perfect query.',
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
        facet: {
          type: 'string',
          enum: ['any', 'always', 'topic'],
          description: '`always` returns only constraints that apply to every task. Default any.',
        },
        limit: { type: 'integer', description: 'Per group, 1..20 (default 5).' },
        detail: { type: 'string', enum: ['snippet', 'full'], description: 'Body detail. Snippet by default; full when you are about to follow the steps.' },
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
      const context = execContext(exec);
      const query = str(args, 'query', { fallback: '', maxChars: 500 });
      const scopeKind = oneOf(args, 'scope', SCOPES, undefined);
      const onlyClass = oneOf(args, 'class', ['episode', 'boundary', 'procedure'], undefined);
      const facet = oneOf(args, 'facet', ['any', 'always', 'topic'], 'any');
      const limit = int(args, 'limit', { min: 1, max: 20, fallback: 5 });
      const detail = oneOf(args, 'detail', ['snippet', 'full'], 'snippet');
      const scopeKeys = readScopeKeys(context.scopes, { scope: scopeKind, includeGlobal: config('includeGlobal') });

      const found = await search(store, {
        query,
        scopeKeys,
        // The provenance bounds. Naming a place in the tree is a stronger, more honest statement than a scope: "these
        // sessions, not that one" is something the reader actually knows, while a scope is something the machine
        // guessed from a directory.
        within: strList(args, 'within', { maxItems: 8, maxChars: 160 }),
        excluding: strList(args, 'excluding', { maxItems: 8, maxChars: 160 }),
        statuses: ['verified', 'candidate', 'disputed'],
        limit: Math.min(50, limit * 4),
        detail,
        sessionId: context.sessionId,
        scopeKey: context.scopes.workspace,
        channel: store.embedding,
        now: Date.now(),
      });

      const now = store.muNow();
      const groups = { procedure: [], boundary: [], episode: [] };
      const seen = new Set();
      for (const hit of found.hits ?? []) {
        const id = hit.id ?? hit.entry?.id;
        if (typeof id !== 'string' || seen.has(id)) continue;
        seen.add(id);
        const entry = store.get(id).entry;
        if (entry === undefined || entry.validTo !== null) continue;
        const kind = entry.class ?? 'episode';
        if (onlyClass !== undefined && kind !== onlyClass) continue;
        if (facet !== 'any' && kind === 'boundary' && entry.applies !== facet) continue;
        if (groups[kind] === undefined) continue;
        const withReading = withClock(entry, now);
        // Carry the provenance onto the grouped entry. `store.get` returns the row, but the labels are assembled by the
        // search from the node table, and they are the readable half of the path.
        withReading.path = hit.path ?? entry.path ?? null;
        withReading.pathLabels = hit.pathLabels ?? [];
        // Record the hit before returning: a session using a memory is evidence of where that memory belongs, and
        // the set — unlike `inject_count` — counts one occasion once. It is also how a `global` proposal eventually
        // accumulates the evidence to be worth making.
        store.recordHit(id, {
          sessionId: context.sessionId,
          workspace: context.scopes?.workspace,
          mu: now,
        });
        groups[kind].push(withReading);
      }
      for (const kind of Object.keys(groups)) {
        groups[kind].sort((a, b) => a.drift - b.drift);
        groups[kind] = groups[kind].slice(0, limit);
      }

      const total = Object.values(groups).reduce((sum, list) => sum + list.length, 0);
      return {
        query,
        now,
        total,
        groups,
        note:
          total === 0
            ? 'nothing remembered about this; do not treat that as evidence that nothing is true'
            : 'drift is how far the entry has moved since it was last looked at — it is a ruler, not an instruction',
        // The next step belongs in the result rather than in the standing protocol block: it is reference material
        // needed only after deciding to reconcile, so it should cost tokens per recall, not per turn.
        reconcile:
          total === 0
            ? undefined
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
      'Change an existing memory. Pick the action, say why, and for `contest` supply the observation that made you ' +
      'doubt it. `keep` means "I looked and it still holds": it changes nothing and resets the entry\'s drift, and it ' +
      'is the right answer more often than any other. `contest` does not change the entry either — it records the ' +
      'doubt with its evidence and leaves the decision to a person. Use `change` to say whether the claim survived: ' +
      'wording keeps the old title searchable, claim does not, because the old title would then point at something ' +
      'that says otherwise.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id.' },
        action: {
          type: 'string',
          enum: ['compress', 'prune', 'generalize', 'merge', 'delete', 'modify', 'strengthen', 'keep', 'contest'],
          description:
            'compress/prune/generalize/modify rewrite the body (supply `content`); merge folds `target` ids into `id`; ' +
            'delete soft-deletes; strengthen records that repeated use confirmed it; keep means looked and unchanged; ' +
            'contest records a doubt without changing anything.',
        },
        content: { type: 'string', description: 'The new body for compress/prune/generalize/modify.' },
        target: { type: 'array', items: { type: 'string' }, description: 'Source ids to fold in, for merge.' },
        reason: { type: 'string', description: 'Why this change. Required for everything except keep.' },
        change: {
          type: 'string',
          enum: ['wording', 'claim', 'reversal'],
          description:
            'wording = same claim, better words (default); claim = the fact changed; reversal = the old claim was wrong. ' +
            'Only wording inherits the old title, evidence and birth reading.',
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
    execute: async (args) => {
      const id = str(args, 'id', { required: true, maxChars: 64 });
      const action = oneOf(
        args,
        'action',
        ['compress', 'prune', 'generalize', 'merge', 'delete', 'modify', 'strengthen', 'keep', 'contest'],
        undefined,
      );
      if (action === undefined) throw new Error('action is required');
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

      // compress / prune / generalize / modify all end in a rewritten body.
      const content = requiredText(args, 'content', { maxChars: 8000 });
      if (content === undefined) throw new Error(`${action} requires content`);
      const updated = store.update(id, {
        body: content,
        change,
        revisionReason: reason ?? action,
        aliases: strList(args, 'aliases', { maxItems: 16, maxChars: 120 }),
      });
      return { action, entry: withClock(updated.entry, store.muNow()), changed: true };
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
      'Save something learned, in one of three shapes. `episode` = what I tried and what happened: needs situation, ' +
      'attempt, outcome and next, and the outcome must point at a tool call or its output, because a result you ' +
      'cannot point at is a guess. `procedure` = how to do it: needs goal, steps, outcome and a verification ' +
      'command, and it must have been run end to end. `boundary` = what must not happen: needs a constraint stated ' +
      'as a rule, plus the observation that showed why. Prefer recording after a failure that was then solved — a ' +
      'single success is not yet a lesson.',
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
            'episode and boundary: the observation this rests on — a tool call id, a command and its output, a file ' +
            'and line. Without it the record is refused, because a result you cannot point at is a guess.',
        },
        // procedure
        goal: { type: 'string', description: 'procedure: what the steps achieve.' },
        when: { type: 'string', description: 'procedure: the conditions the steps hold under.' },
        steps: { type: 'array', items: { type: 'string' }, description: 'procedure: the ordered steps.' },
        outcomeKey: {
          type: 'string',
          description:
            'procedure: the observable end state. Two procedures with the same goal and outcome but different steps ' +
            'are alternatives, not duplicates, and are kept side by side.',
        },
        verifyCmd: { type: 'string', description: 'procedure: how to re-run and confirm it still works.' },
        // boundary
        constraint: { type: 'string', description: 'boundary: the rule itself, as must/must-not.' },
        strength: {
          type: 'string',
          enum: ['hard', 'soft', 'advisory'],
          description: 'boundary: hard refuses, soft warns, advisory only records. Default hard.',
        },
        applies: { type: 'string', enum: ['always', 'topic'], description: 'Default topic: only when the subject comes up.' },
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
      const context = execContext(exec);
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
      const status = 'verified';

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
          applies: oneOf(args, 'applies', ['always', 'topic'], 'topic'),
          whenCondition: constraint,
        };
      }

      const result = store.write({
        kind: cls === 'boundary' ? 'rule' : cls === 'procedure' ? 'procedural' : 'episodic',
        class: cls,
        scope: scopeKind,
        scopeKey: scopeKeys[0] ?? context.scopes.workspace,
        scopeLabel: scopeKind,
        title,
        body: fields.whenCondition !== undefined && cls === 'episode' ? body : body,
        trustSource: 'tool',
        // The evidence requirement is enforced above, so this writes with its grounding established. Saying so here —
        // rather than leaving the store to infer it from the presence of an evidence field — is what keeps the old
        // conservative fallback intact for callers that merely happen to carry a citation.
        status,
        evidence: { quote: evidence },
        sourceSession: context.sessionId,
        // The session is the directory: record which conversation produced this, and what it was called.
        sourceSessionTitle: str(args, 'sessionTitle', { fallback: undefined, maxChars: 200 }) ?? null,
        hitSessions: [{ id: context.sessionId, workspace: context.scopes?.workspace, mu: store.muNow() }],
        // v14: the memory's place in the provenance tree. This is what lets a later reader decide whether the memory
        // applies to their situation from the path alone — without opening it.
        ...writeProvenance(context, str(args, 'sessionTitle', { fallback: undefined, maxChars: 200 }), deps),
        ...fields,
      });
      return result;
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
      'conversations — not because it feels important. This only ever proposes: the text is stored as a candidate and ' +
      'a person approves it. The plugin never edits AGENTS.md itself, because a wrong rule in a file that loads every ' +
      'turn would be wrong everywhere at once.',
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
    execute: async (args) => {
      const id = str(args, 'id', { required: true, maxChars: 64 });
      const text = requiredText(args, 'text', { maxChars: 4000 }) ?? (() => { throw new Error('text is required'); })();
      const why = requiredText(args, 'why', { maxChars: 2000 }) ?? (() => { throw new Error('why is required'); })();
      return store.proposeGraduation(id, { text, why });
    },
  };

  const get = {
    name: 'loci_get',
    description:
      'Read one memory in full by id, with its revision history and the verbatim evidence behind it. ' +
      'Use after `loci_search`, or when the injected index names an id you need the details of. ' +
      'History shows what the fact used to be and when it was superseded — cite the current revision, not an old one.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string', description: 'Memory id, e.g. m_01J...' },
        revision: { type: 'integer', description: 'Read one historical revision instead of the current one.' },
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
      const includeHistory = bool(args, 'includeHistory', true);
      const context = execContext(exec);
      assertInScope(store, id, readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') }), 'loci_get');
      const result = store.get(id, { revision, includeHistory });
      // A read counter is what separates "the index line was enough" from "the model
      // had to open it". It must never fail the read itself.
      if (result?.entry !== undefined) {
        try {
          store.recordRead(result.entry.id);
        } catch {
          /* counting is best effort */
        }
      }
      return result;
    },
  };

  const forget = {
    name: 'loci_forget',
    description:
      'Soft-delete a memory you know is wrong or obsolete, or restore one deleted by mistake. ' +
      'Deletion keeps every revision in history and is recorded in the audit log; nothing is physically erased here. ' +
      'Prefer this over writing a contradictory entry when the old one is simply false.',
    parameters: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        mode: { type: 'string', enum: ['soft', 'restore'], description: 'Default soft.' },
        reason: { type: 'string', description: 'Why it is being removed; recorded in the audit log.' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderForget(value) }],
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => false,
    execute: async (args, exec) => {
      const id = str(args, 'id', { required: true, maxChars: 64 });
      const mode = oneOf(args, 'mode', ['soft', 'restore'], 'soft');
      const reason = str(args, 'reason', { fallback: undefined, maxChars: 200 });
      const context = execContext(exec);
      // Without this, a model that had seen an id from another project could soft-delete
      // it. Deletion is the one operation where an unscoped id is worse than a bad read.
      assertInScope(store, id, readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') }), 'loci_forget');
      return store.forget(id, { mode, reason, actor: 'model' });
    },
  };

  const stats = {
    name: 'loci_stats',
    description:
      'Report the memory store: counts by kind and status, pending candidates, the injected-section size of the latest request, ' +
      'retrieval channel health, and the database location. Use it when the user asks what is remembered, or when recall looks wrong.',
    parameters: {
      type: 'object',
      properties: {
        scope: { type: 'string', enum: SCOPES, description: 'Limit counts to one scope (default: every scope in this session’s read set).' },
      },
      required: [],
      additionalProperties: false,
    },
    output: {
      schema: OUTPUT_SCHEMA,
      render: (_args, value) => [{ type: 'text', text: renderStats(value) }],
    },
    timeoutMs: 10_000,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const context = execContext(exec);
      const scopeKind = oneOf(args, 'scope', SCOPES, undefined);
      const scopeKeys = scopeKind === undefined
        ? readScopeKeys(context.scopes, { includeGlobal: config('includeGlobal') })
        : [context.scopes[scopeKind]];
      const result = store.stats({ scopeKeys });
      return {
        ...result,
        audit: store.auditTail(5).map((event) => ({ ts: event.ts, event: event.event, ...(event.id === undefined ? {} : { id: event.id }) })),
      };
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
            'How many fixture questions, 1-5. Defaults to 2. Each question costs two model calls at roughly half a minute each, plus two control calls that always run first.',
        },
        dryRun: { type: 'boolean', description: 'Seed the fixture and stop before calling the model.' },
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
      const context = execContext(exec);
      const complete = deps.modelComplete?.();
      if (complete === undefined) return { error: 'no model route available' };
      return runAnswerEval({
        store,
        scopes: context.scopes,
        complete,
        limit: Number.isFinite(args?.questions) ? Number(args.questions) : 2,
        dryRun: args?.dryRun === true,
        log,
      });
    },
  };

  return [recall, record, write, searchTool, get, forget, stats, answerEval, revise, graduate];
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
  lines.push('', 'nothing has been written to AGENTS.md; a person approves that, because the file loads every turn.');
  return lines.join('\n');
}

/**
 * One readable line for where an entry came from.
 *
 * The path is the semantics, so it has to be legible: ids alone (`session:28851ce6-...`) tell a reader nothing they can
 * act on, while "session「排查代理端口」← workspace「hermes」← device「invictus」" lets them decide without opening the
 * entry. Leaf first, because that is the most specific fact and the one most likely to decide the question.
 *
 * @param entry - a recall group entry.
 * @returns a short string, or '' when no provenance was recorded.
 */
function renderOrigin(entry) {
  const labels = Array.isArray(entry.pathLabels) ? entry.pathLabels : [];
  if (labels.length === 0) return '';
  const parts = [];
  // Skip the user and device levels from the tail-first list: the session and workspace carry the meaning, and the
  // device matters only when it is not the one we are on.
  for (const node of [...labels].reverse()) {
    if (node.kind === 'user') continue;
    const text = node.label === '' ? node.id : node.label;
    parts.push(node.kind === 'session' ? `session「${text}」` : `${node.kind}「${text}」`);
  }
  return parts.join(' ← ');
}

function renderRecall(value) {
  const head = value.total === 0
    ? `nothing remembered for "${value.query}" (clock ${value.now.toFixed(1)})`
    : `clock ${value.now.toFixed(1)} · ${value.total} entr${value.total === 1 ? 'y' : 'ies'}`;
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
      lines.push(`  ${entry.id} · ${entry.status} ${clock}`);
      lines.push(`    ${entry.title}`);
      if (key === 'procedure' && entry.goal) lines.push(`    goal: ${entry.goal}`);
      if (key === 'boundary' && entry.strength !== 'hard') lines.push(`    strength: ${entry.strength}`);
      if (entry.whenCondition) lines.push(`    when: ${entry.whenCondition}`);
      const body = String(entry.body ?? '').replace(/\n{2,}/g, '\n').trim();
      for (const line of body.split('\n')) lines.push(`    ${line}`);
      if (Array.isArray(entry.steps) && entry.steps.length > 0) {
        entry.steps.forEach((step, index) => lines.push(`    ${index + 1}. ${step}`));
      }
      if (entry.verifyCmd) lines.push(`    verify: ${entry.verifyCmd}`);
      // Where it came from. Rendered because it is the part a reader uses to judge applicability: an entry from
      // another project, another device or another session is not noise to be filtered out, it is information that
      // may or may not apply — and only this line lets the reader tell which.
      const origin = renderOrigin(entry);
      if (origin !== '') lines.push(`    from: ${origin}`);
    }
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

function renderRevise(value) {
  const entry = value.entry ?? {};
  const head = `${value.action} · ${entry.id}@${entry.revision} · ${entry.status}`;
  const lines = [head];
  if (value.changed === false) {
    lines.push('nothing changed; the entry was looked at and the clock reading for it was reset');
  }
  if (value.contest !== undefined && value.contest !== null) {
    lines.push(`doubt recorded: ${value.contest.kind ?? 'unspecified'} — a person decides, the entry is unchanged`);
  }
  if (Array.isArray(value.merged) && value.merged.length > 0) {
    lines.push(`folded in: ${value.merged.join(', ')} (kept as superseded, not deleted)`);
  }
  if (entry.lineage?.change && entry.lineage.change !== 'wording') {
    lines.push(`change kind: ${entry.lineage.change} — the old wording was not inherited, because it no longer describes this`);
  }
  if (Array.isArray(entry.aliases) && entry.aliases.length > 0) {
    lines.push(`still findable as: ${entry.aliases.slice(0, 6).join(', ')}`);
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
    `saved ${entry.id}@${entry.revision} · ${entry.status} · ${entry.kind} · ${entry.scope}:${entry.scopeLabel}`,
  ];
  if (Array.isArray(value.merged) && value.merged.length > 0) {
    lines.push(
      `merged ${value.merged.join(', ')} into ${entry.id}; the sources are superseded and no longer injected, and their history stays readable`,
    );
  }
  if (value.deduplicated === true) lines.push('an identical entry already existed; returned it unchanged');
  if (value.updated === true) lines.push(`new revision; revision ${entry.revision - 1} is closed but still readable`);
  if (entry.status === 'candidate') {
    lines.push(
      'status: candidate — not injected and not used for answers until a person approves it in Memory → Review. ' +
        'Tell the user this entry is not active yet; do not try to approve it yourself.',
    );
  }
  if (entry.status === 'disputed') lines.push('status: disputed — quarantined because the text reads like an instruction');
  if (entry.flags?.includes('secret-redacted')) lines.push('a credential-like string was redacted before storage');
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
  if (value.hasMore) lines.push('next page: call loci_search again with the cursor above');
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
    return 'No memory with that id. It may have been purged, or the id was mistyped — use loci_search to find it.';
  }
  const lines = [
    `${entry.id}@${entry.revision} · ${entry.kind} · ${entry.status} · ${entry.scope}:${entry.scopeLabel}`,
    `title: ${renderSafe(entry.title)}`,
    `valid: ${formatDate(entry.validFrom)} → ${entry.validTo === null ? 'now' : formatDate(entry.validTo)}`,
  ];
  if (entry.pinned) lines.push('pinned');
  if (entry.tags.length > 0) lines.push(`tags: ${entry.tags.join(', ')}`);
  // A citation is only useful if the reader can see it next to the claim.
  if (typeof entry.sourceRef === 'string' && entry.sourceRef.length > 0) {
    lines.push(`source: ${renderSafe(entry.sourceRef)}`);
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
    if (typeof value === 'string' && value.length > 0) lines.push(`${label}: ${renderSafe(value)}`);
  }
  const quote = entry.evidence?.quote;
  if (typeof quote === 'string' && quote.length > 0) {
    lines.push('', `evidence: “${renderSafe(quote)}”${entry.sourceSession ? ` (session ${entry.sourceSession})` : ''}`);
  }
  // Declared relations are the only place a partial correction is visible: the entry
  // itself reads as one fact, and "this disagrees with m_yyy on one clause" lives here.
  const relations = (Array.isArray(value.edges) ? value.edges : []).filter(
    (edge) => edge.relation === 'conflicts' || edge.relation === 'extends',
  );
  if (relations.length > 0) {
    lines.push('', 'relations:');
    for (const edge of relations) {
      const other = edge.src_id === entry.id ? edge.dst_id : edge.src_id;
      const direction = edge.src_id === entry.id ? '→' : '←';
      lines.push(`- ${edge.relation} ${direction} ${other}`);
    }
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

function renderForget(value) {
  if (value.mode === 'restore') return `restored ${value.id} as a candidate; verify it again before relying on it`;
  return `soft-deleted ${value.id}; revisions stay readable and the deletion is in the audit log`;
}

function renderStats(value) {
  const statuses = Object.entries(value.byStatus ?? {}).map(([key, count]) => `${key}=${count}`).join(' ') || 'none';
  const kinds = Object.entries(value.byKind ?? {}).map(([key, count]) => `${key}=${count}`).join(' ') || 'none';
  const scopes = Object.entries(value.byScope ?? {}).map(([key, count]) => `${key}=${count}`).join(' ') || 'none';
  const lines = [
    `store: ${value.memoryRoot}`,
    `schema v${value.schemaVersion} · index rev ${value.indexRev} · ${value.revisions} revisions · ${value.dbBytes} bytes`,
    `status: ${statuses}`,
    `kind: ${kinds}`,
    `scope: ${scopes}`,
    `pending candidates: ${value.pendingCandidates} · disputed: ${value.disputed}`,
    `last injection: ${value.lastInjection === null ? 'none yet' : `${value.lastInjection.bytes} bytes, ${value.lastInjection.listed} listed, ${value.lastInjection.hidden} hidden`}`,
    `retrieval: lexical+entity ${value.vector?.mode === 'http' && value.vector.healthy ? '+ vector (healthy)' : `+ vector ${value.vector?.mode ?? 'off'}${value.vector?.lastError ? ` (${value.vector.lastError})` : ''}`}`,
  ];
  if (Array.isArray(value.audit) && value.audit.length > 0) {
    lines.push(`audit tail: ${value.audit.map((event) => event.event).join(', ')}`);
  }
  return lines.join('\n');
}

export { MemoryNotFoundError, MemoryRejectedError, RevisionConflictError };

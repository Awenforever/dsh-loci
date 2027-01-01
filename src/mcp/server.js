#!/usr/bin/env node
/**
 * Optional MCP facade over the same store.
 *
 * Design constraints, in order:
 * 1. The native plugin is the first-class citizen; this process is a *reader*
 *    by default so exposing memory to another agent cannot silently rewrite it.
 * 2. It opens the same SQLite file read-only, so a Harness running beside it is
 *    never blocked and this process never migrates, writes audit lines, or
 *    repairs anything.
 * 3. Write mode (`--allow-write`) still refuses `status` escalation and purge:
 *    an external agent may propose a candidate, never certify one.
 *
 * Transport: JSON-RPC 2.0 over stdio (MCP `2024-11-05`), one JSON object per line.
 * Usage: node src/mcp/server.js [--home <path>] [--allow-write]
 */
import { createInterface } from 'node:readline';
import { PACKAGE_VERSION, loadStoreConfig, openFacadeStore } from './store-facade.js';
import { resolveChain, renderOrigin } from '../host/provenance.js';
import { attachPathLabels } from '../host/store/search.js';
import { readScopeKeys, resolveScopes } from '../host/scope.js';
import { parseAsOfInstant } from '../host/asof.js';
import { formatDate } from '../host/inject/index-section.js';
import {
  branchContextFromForest,
  formatProcedureBranchHint,
  formatProcedureBranchLines,
  outlineFragment,
  procedureBranchContext,
  readProcedureForest,
} from '../host/store/procedure-tree.js';

const argv = process.argv.slice(2);
const flagValue = (name) => {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith('--') ? '' : value;
};
const allowWrite = argv.includes('--allow-write');
const home = flagValue('home');
const cwdFlag = flagValue('cwd');
const sessionFlag = flagValue('session');
// Without an explicit scope the facade reads nothing. A stdio MCP server is
// configured once and then used by every agent that mounts it, so "all scopes"
// would hand one project's memory to another project's agent. The default is
// therefore the working directory the server was started in — an explicit
// `--cwd` (or `--session`) widens it deliberately.
const scopes = resolveScopes({
  home,
  cwd: cwdFlag === undefined || cwdFlag === '' ? process.cwd() : cwdFlag,
  sessionId: sessionFlag === '' || sessionFlag === undefined ? undefined : sessionFlag,
});

const { store, paths } = openFacadeStore({ home, readOnly: !allowWrite });

/** Who is calling, as of the `initialize` handshake. Replaced per connection. */
let mcpClient = { key: 'unnamed-mcp-client@unknown', label: 'unnamed MCP client' };

const TOOLS = [
  {
    name: 'loci_search',
    description:
      'Search the user\'s long-term memory (episodes, boundaries, procedures). Hybrid lexical + entity retrieval; returns total and a cursor. Optional class and tags filters narrow the hits (tags: every named tag must be present); optional asOf (ISO 8601 date or timestamp) reads the memories that were current at that instant instead of now. When more hits exist the text ends with a "next cursor: <token>" line; pass that token as cursor with the same query, scope, class, tags and asOf (limit may change) to fetch the next page. A cursor that is invalid (including a non-string cursor) or that belongs to another query or filter set is returned as a tool error (isError true), never as an empty page. limit must be a whole number from 1 to 50 (default 10); anything else is a tool error too. class, detail and scope must be one of their schema values and tags must be an array (non-string / blank tag entries are ignored and trimmed); any other value is a tool error.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50, description: 'Page size: a whole number from 1 to 50 (default 10). Any other value (string, fraction, out of range) is a tool error.' },
        // 8.6.111: describe the opaque cursor the tool already accepted (and prints as "next cursor: …"); additive text only.
        cursor: { type: 'string', description: 'Opaque token from a previous page\'s "next cursor:" line; reuse it with the same query, scope, class, tags and asOf (limit may change). An invalid or mismatched cursor is a tool error.' },
        detail: { type: 'string', enum: ['snippet', 'overview', 'full'] },
        class: { type: 'string', enum: ['episode', 'boundary', 'procedure'], description: 'Restrict results to one class.' },
        // 8.6.97: the tag filter the CLI gained in 8.6.96, now on the facade too — search() already supports it
        // (every named tag must be present, AND). Additive property; class/scope/cursor unchanged.
        tags: { type: 'array', items: { type: 'string' }, description: 'Only entries carrying every named tag (all must be present).' },
        // 8.6.100: optional as-of read — search()'s existing as-of view (the revision that was current at the instant)
        // behind the same strict parser loci_get uses. Additive property; omitted = present-time search as before.
        asOf: { type: 'string', description: 'ISO 8601 date or timestamp; returns the memories that were current at that instant instead of now.' },
        scope: { type: 'string', enum: ['session', 'workspace', 'project', 'global'] },
      },
      required: ['query'],
    },
  },
  {
    name: 'loci_get',
    description: 'Read one memory in full by id: class, body, the fields its class uses, revision history and evidence quote. Pass asOf to read the revision that was current at an ISO 8601 instant instead of the present head. id must be a non-empty string (missing / null / blank gives "id is required"; any other type gives "id must be a string"); revision must be an integer (a numeric string is still accepted; booleans, arrays, objects and blank strings give "revision must be an integer").',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        revision: { type: 'integer' },
        asOf: { type: 'string', description: 'ISO 8601 date or timestamp; returns the revision that was current then.' },
      },
      required: ['id'],
    },
  },
  {
    name: 'loci_stats',
    description: 'Counts, injection budget use, and retrieval channel health.',
    inputSchema: { type: 'object', properties: {} },
  },
];

if (allowWrite) {
  TOOLS.push({
    name: 'loci_write',
    description:
      'Propose a memory for the user\'s store. Pick the class and supply the fields it requires: episode needs situation, attempt, outcome, next; procedure needs goal, steps, outcomeKey, verifyCmd (and optionally when); boundary needs constraint (and optionally strength and exceptions). Every class needs evidence — the observation the claim rests on. The entry records which MCP client wrote it, because an external client has no DSH session to attest to. Never write secrets. scope must be workspace, project or global (session is accepted as an alias for workspace); strength must be hard, soft or advisory; tags and entities must be arrays; exceptions must be an array of strings on a boundary only: explicit single-line cases where the rule does not apply, each 1 to 300 characters, at most 20, trimmed and de-duplicated; an invalid value is a tool error and nothing is written.',
    inputSchema: {
      type: 'object',
      properties: {
        class: { type: 'string', enum: ['episode', 'boundary', 'procedure'], description: 'Shape of the record. Required (the retired kind values procedural/rule/semantic/episodic are mapped when class is absent).' },
        title: { type: 'string' },
        body: { type: 'string' },
        evidence: { type: 'string', description: 'What the claim rests on: an observation, a command and its output, a file and line. Required for every class.' },
        scope: { type: 'string', enum: ['workspace', 'project', 'global'] },
        situation: { type: 'string', description: 'episode: the condition it applies under.' },
        attempt: { type: 'string', description: 'episode: what was tried.' },
        outcome: { type: 'string', description: 'episode: what happened.' },
        next: { type: 'string', description: 'episode: what to do next time.' },
        goal: { type: 'string', description: 'procedure: what the steps achieve.' },
        when: { type: 'string', description: 'procedure: the conditions the steps hold under.' },
        steps: { type: 'array', items: { type: 'string' }, description: 'procedure: the ordered steps.' },
        outcomeKey: { type: 'string', description: 'procedure: the observable end state.' },
        verifyCmd: { type: 'string', description: 'procedure: how to re-run and confirm it still works.' },
        constraint: { type: 'string', description: 'boundary: the rule itself, as must or must-not.' },
        strength: { type: 'string', enum: ['hard', 'soft', 'advisory'], description: 'boundary: hard refuses, soft warns, advisory only records. Default hard.' },
        exceptions: { type: 'array', items: { type: 'string' }, description: 'boundary: explicit cases where the rule does not apply, one single-line exception per array item. Absent, null or [] means no exceptions.' },
        tags: { type: 'array', items: { type: 'string' } },
        entities: { type: 'array', items: { type: 'string' } },
      },
      required: ['class', 'title', 'body', 'evidence'],
    },
  });
}

// 8.6.169 (round 218): the facade's plain-text answers are read by external agents; keep every single-line label on one
// line. Titles, lesson fields and procedure/boundary fields can hold newlines and tabs (cleanText keeps them; procedure
// fields are stored as supplied). line() folds a value to one printable line: ANSI CSI removed, cleanText controls ->
// spaces, whitespace collapsed to single spaces, trimmed. Multi-line body/evidence blocks are not folded here.
const line = (value) => outlineFragment(value);

/** Render a search result as text content. */
function renderSearch(result, asOf) {
  // 8.6.100: an as-of search says so on its first line (` · as of <ISO>`), like the host/CLI search surfaces — a past
  // answer must not read as the present. Present-time calls print the header exactly as before.
  const asOfNote = asOf === undefined ? '' : ` · as of ${new Date(asOf).toISOString()}`;
  const lines = [`total=${result.total} returned=${result.returned} hasMore=${result.hasMore}${result.partial ? ' partial=true' : ''}${asOfNote}`];
  for (const hit of result.hits) {
    lines.push(`${hit.id} · ${hit.class ?? 'entry'} · ${line(hit.title)}`);
    // One-line procedure branch hint (8.6.27), identical wording to the host recall hint: a procedure with live siblings
    // under the same normalized goal says how many there are and how many are interchangeable alternatives.
    if (typeof hit.procedureBranchHint === 'string' && hit.procedureBranchHint.length > 0) lines.push(`  ${hit.procedureBranchHint}`);
    // The same origin line MCP `loci_get` (8.6.15) and the host's recall print: readable labels with the session and
    // workspace node ids bracketed, so an external agent can judge applicability by the same fact the host model sees.
    // Hits already carry pathLabels from `search()`; an entry that predates the provenance tree yields no line.
    const origin = renderOrigin(hit);
    if (origin !== '') lines.push(`  from: ${origin}`);
    if (hit.snippet) lines.push(`  ${hit.snippet.replace(/\s+/g, ' ').slice(0, 240)}`);
    // 8.6.91: search hits carry flags now — a secret-redacted hit says a credential-like value was removed before storage.
    if (Array.isArray(hit.flags) && hit.flags.includes('secret-redacted')) lines.push('  note: a credential-like string was redacted before storage');
  }
  // 8.6.85: same honesty rule as host loci_recall — when the safety gate withholds entries under this search's filters
  // (scope, class — not the query text), say how many; otherwise an MCP caller cannot tell whether the store is
  // empty or the gate is holding entries back. Count only: this facade has no includeQuarantined switch, so withheld
  // text stays out of the tool output.
  if (Number(result.withheld) > 0) {
    lines.push(`withheld: ${result.withheld} entr${Number(result.withheld) === 1 ? 'y' : 'ies'} in your readable scopes withheld by the safety gate (instruction-shaped or index-echo) and not searchable · the user can review them in the panel Archive tab or with dsh-loci review`);
  }
  if (result.hasMore) lines.push(`next cursor: ${result.cursor}`);
  return lines.join('\n');
}

/** The class a write asks for; retired \`kind\` values are mapped, unknown shapes refused rather than stored as episodes. */
function requestedWriteClass(args) {
  const explicit = typeof args?.class === 'string' ? args.class.trim() : '';
  if (explicit !== '') {
    if (!['episode', 'boundary', 'procedure'].includes(explicit)) {
      throw new Error(`class must be episode, boundary or procedure; got "${explicit}"`);
    }
    return explicit;
  }
  const legacy = typeof args?.kind === 'string' ? args.kind.trim() : '';
  if (legacy === 'procedural') return 'procedure';
  if (legacy === 'rule') return 'boundary';
  if (legacy === 'semantic' || legacy === 'episodic') return 'episode';
  throw new Error('class is required: episode, boundary or procedure');
}

/**
 * The folded one-line `exceptions: …` label for a stored boundary that carries exceptions, or '' when it has none.
 * 8.6.178 (round 227): shared by loci_get's class fields and loci_write's success confirmation so the read and the
 * write reply always fold and join the stored list the same way (line() strips ANSI/control characters and folds
 * whitespace, including tabs in legacy rows, so a stored item cannot break the label onto a second line).
 */
function boundaryExceptionsLabel(entry) {
  return Array.isArray(entry?.exceptions) && entry.exceptions.length > 0
    ? `exceptions: ${entry.exceptions.map((item) => line(String(item))).join('; ')}`
    : '';
}

/**
 * The truth notes for an entry's stored flags, in this facade's read wording: a redaction note when a credential-like
 * string was removed before storage, and the withheld warning when the safety gate flagged `instruction-like` or
 * `index-echo`. 8.6.179 (round 228): shared by loci_get and loci_write's success reply, so an external caller learns
 * at write time that its proposal was withheld from recall/search/injection (the lifecycle status stays active) or
 * that a credential-like string was redacted. Clean entries get no notes.
 */
function flagNotes(entry) {
  const notes = [];
  const flags = Array.isArray(entry?.flags) ? entry.flags.filter((flag) => typeof flag === 'string' && flag.length > 0) : [];
  if (flags.includes('secret-redacted')) notes.push('note: a credential-like string was redacted before storage');
  const withheld = flags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
  if (withheld.length > 0) {
    notes.push(`withheld (${withheld.join(', ')}) — the safety gate keeps this out of recall, search and injection; a person can release it from quarantine (dsh-loci review · panel Archive → Quarantined)`);
  }
  return notes;
}

/** One-line summary of the fields each class carries, for loci_get. */
function renderClassFields(entry) {
  const text = (value) => (typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined);
  const lines = [];
  const cls = entry.class ?? 'episode';
  if (cls === 'procedure') {
    if (text(entry.goal) !== undefined) lines.push(`goal: ${line(entry.goal)}`);
    if (text(entry.whenCondition) !== undefined) lines.push(`when: ${line(entry.whenCondition)}`);
    if (Array.isArray(entry.steps) && entry.steps.length > 0) lines.push('steps:', ...entry.steps.map((step, index) => `  ${index + 1}. ${line(step)}`));
    if (text(entry.outcomeKey) !== undefined) lines.push(`outcomeKey: ${line(entry.outcomeKey)}`);
    if (text(entry.verifyCmd) !== undefined) lines.push(`verifyCmd: ${line(entry.verifyCmd)}`);
  } else if (cls === 'boundary') {
    if (text(entry.whenCondition) !== undefined) lines.push(`constraint: ${line(entry.whenCondition)}`);
    lines.push(`strength: ${entry.strength ?? 'hard'}`);
    // 8.6.95: the host's loci_get prints a boundary's explicit exceptions and its lineage (written by boundary-algebra
    // operations) too; an external agent applying a rule needs to know where it does NOT apply. Additive lines after
    // strength, same wording as the host; whitespace in an exception is folded so a legacy multi-line value cannot
    // forge a line in the plain-text answer. Absent fields print nothing.
    const exceptions = boundaryExceptionsLabel(entry);
    if (exceptions !== '') lines.push(exceptions);
    if (entry.lineage && typeof entry.lineage === 'object' && Object.keys(entry.lineage).length > 0) {
      lines.push(`lineage: ${JSON.stringify(entry.lineage).slice(0, 300)}`);
    }
  } else {
    if (text(entry.whenCondition) !== undefined) lines.push(`situation: ${line(entry.whenCondition)}`);
    if (text(entry.attempt) !== undefined) lines.push(`attempt: ${line(entry.attempt)}`);
    if (text(entry.outcome) !== undefined) lines.push(`outcome: ${line(entry.outcome)}`);
    if (text(entry.next) !== undefined) lines.push(`next: ${line(entry.next)}`);
  }
  return lines;
}

/** The one scope a caller asked for, or undefined for the default read set. */
function requestedScope(args) {
  const value = args?.scope;
  return ['session', 'workspace', 'project', 'global'].includes(value) ? value : undefined;
}

/** The scope key that owns an id, so a read can be authorised against the read set. */
function readScopeOf(store, id) {
  const row = store.db.prepare('SELECT scope_key FROM memory WHERE id = ? LIMIT 1').get(id);
  return row?.scope_key ?? '';
}

/** Call one tool. */
async function callTool(name, args) {
  switch (name) {
    case 'loci_search': {
      // 8.6.116: the remaining filter / format inputs follow the inputSchema too. Before this an invalid class was
      // dropped (the caller asking for class "boundaries" silently got every class), an invalid detail fell back to
      // snippet, an invalid scope silently widened to the default read set, a non-array tags string silently meant "no
      // tag filter", and a non-string query was coerced with String(...). Each is now a tool error (isError true),
      // thrown before search() is called; absent / null still means "not given" and a tags array keeps its documented
      // element leniency (non-strings and blanks ignored, trimmed, de-duplicated). asOf stays with its strict parser.
      if (args?.query !== undefined && args?.query !== null && typeof args.query !== 'string') throw new Error('query must be a string');
      const query = String(args?.query ?? '').trim();
      if (query.length === 0) throw new Error('query is required');
      // 8.6.115: validate the two inputs a paginating caller sends repeatedly before anything touches search().
      // limit used to flow through Number(...) unguarded: "abc" / {} became NaN and search() returned an empty 0-hit
      // page with hasMore=true, 2.5 reached SQLite as a fractional LIMIT and out-of-range values were clamped. Per the
      // inputSchema, limit is an integer 1..50; absent / null still means default 10. A non-string cursor used to be
      // ignored silently, so a caller with a malformed token was handed page 1 again; it is now the same invalid-cursor
      // tool error as an undecodable string token. Both errors become { content: [...], isError: true } in JSON-RPC.
      const rawLimit = args?.limit;
      if (rawLimit !== undefined && rawLimit !== null && !(typeof rawLimit === 'number' && Number.isInteger(rawLimit) && rawLimit >= 1 && rawLimit <= 50)) {
        throw new Error('limit must be a whole number from 1 to 50');
      }
      const rawCursor = args?.cursor;
      if (rawCursor !== undefined && rawCursor !== null && typeof rawCursor !== 'string') {
        throw new Error('invalid cursor (pass the cursor value printed by a previous search)');
      }
      const rawClass = args?.class;
      if (rawClass !== undefined && rawClass !== null && !['episode', 'boundary', 'procedure'].includes(rawClass)) {
        throw new Error('class must be one of episode, boundary, procedure');
      }
      const rawDetail = args?.detail;
      if (rawDetail !== undefined && rawDetail !== null && !['snippet', 'overview', 'full'].includes(rawDetail)) {
        throw new Error('detail must be one of snippet, overview, full');
      }
      const rawScope = args?.scope;
      if (rawScope !== undefined && rawScope !== null && !['session', 'workspace', 'project', 'global'].includes(rawScope)) {
        throw new Error('scope must be one of session, workspace, project, global');
      }
      const rawTags = args?.tags;
      if (rawTags !== undefined && rawTags !== null && !Array.isArray(rawTags)) {
        throw new Error('tags must be an array of strings');
      }
      const { search } = await import('../host/store/search.js');
      const scopeKeys = readScopeKeys(scopes, { scope: requestedScope(args) });
      const onlyClass = rawClass ?? undefined;
      // 8.6.97: optional tags filter — trimmed, de-duplicated non-empty strings only (non-string / blank array entries
      // are still ignored; the value itself must be an array when given, 8.6.116); an empty list means no tag filter.
      // All named tags must be present.
      const onlyTags = Array.isArray(rawTags)
        ? [...new Set(rawTags.filter((tag) => typeof tag === 'string').map((tag) => tag.trim()).filter((tag) => tag.length > 0))]
        : [];
      // 8.6.100: optional asOf — same strict parser and rules as loci_get / the CLI search / the host tools: a bare date
      // or offset-less timestamp is UTC; impossible dates and non-ISO strings are refused (asOf must be an ISO 8601
      // date or timestamp, got "..."), a non-string as asOf must be a string. undefined / null = present-time search.
      const hasAsOf = args?.asOf !== undefined && args?.asOf !== null;
      const asOf = hasAsOf ? parseAsOfInstant(args.asOf) : undefined;
      const result = await search(store, {
        query,
        scopeKeys,
        ...(asOf === undefined ? {} : { asOf }),
        statuses: ['active'],
        classes: onlyClass === undefined ? undefined : [onlyClass],
        ...(onlyTags.length === 0 ? {} : { tags: onlyTags }),
        limit: rawLimit ?? 10,
        cursor: typeof rawCursor === 'string' ? rawCursor : undefined,
        detail: rawDetail ?? 'snippet',
      });
      // 8.6.111: a rejected cursor is a tool error (isError true), never a rendered empty page. search() reports
      // cursor-invalid for an undecodable token on ANY query (8.6.110) and cursor-mismatch for a decodable cursor that
      // belongs to another query / read set / filter set (or to a query with no searchable plan). Before this,
      // renderSearch printed "total=0 returned=0 hasMore=false" for both, so an MCP caller could not tell a rejected
      // cursor from "no more hits". The wording is the CLI's refusal without its "search: " prefix, and the thrown
      // Error becomes { content: [{ type: 'text', text: message }], isError: true } in the JSON-RPC result.
      if (result.error === 'cursor-invalid') throw new Error('invalid cursor (pass the cursor value printed by a previous search)');
      if (result.error === 'cursor-mismatch') throw new Error('cursor does not match this query or its filters (run the search again to get a fresh cursor)');
      if (result.error !== undefined) throw new Error(`search failed: ${String(result.error)}`);
      // Procedure branch hints on MCP search hits (8.6.27), matching the hint host loci_recall prints (8.6.26). The live
      // forest is read lazily once per search, in the caller's readable scopes; only procedure hits are looked up; best
      // effort so a hint can never fail a search. 8.6.100: only for present-time searches — the forest is the live one,
      // and saying "N live under this goal" about a past as-of answer would mix two moments (a past hit keeps its
      // historical row; no hint is attached).
      if (asOf === undefined && result.hits.some((hit) => hit.class === 'procedure')) {
        try {
          // Count over the same readable scopes MCP `loci_get` uses below (`readScopeKeys(scopes)` — the caller's
          // full readable set, not the narrowed `scope` argument), so the hint's count and the list loci_get prints
          // agree even when the search was scoped (8.6.32).
          const branchForest = readProcedureForest(store.db, { scopeKeys: readScopeKeys(scopes), now: typeof store.now === 'function' ? store.now() : Date.now() });
          for (const hit of result.hits) {
            if (hit.class !== 'procedure') continue;
            const found = store.get(hit.id, { revision: Number.isSafeInteger(hit.revision) ? hit.revision : undefined }).entry;
            if (found === undefined) continue;
            const hint = formatProcedureBranchHint(branchContextFromForest(branchForest, found), hit.id);
            if (hint !== null) hit.procedureBranchHint = hint;
          }
        } catch {
          /* branch hints are optional context; the search result itself is complete without them */
        }
      }
      return renderSearch(result, asOf);
    }
    case 'loci_get': {
      // 8.6.120: validate id and the revision type before any lookup. The inputSchema requires id (string) and declares
      // revision an integer; before this a missing id became `memory not found: `, id: {} became `memory not found:
      // [object Object]`, id: 123 was coerced to "123", and Number(revision) turned revision: true into 1 (a successful
      // read of revision 1). Missing / null / empty / whitespace-only id -> "id is required"; any other non-string id
      // -> "id must be a string". revision accepts a finite number (integer rules below) or a numeric string (documented
      // lenience kept for older clients); booleans, arrays, objects, empty or whitespace strings -> "revision must be an
      // integer". null / absent still mean "not given", asOf stays with its strict parser.
      const rawId = args?.id;
      if (rawId === undefined || rawId === null || (typeof rawId === 'string' && rawId.trim().length === 0)) throw new Error('id is required');
      if (typeof rawId !== 'string') throw new Error('id must be a string');
      const id = rawId;
      // Same clock reading and the same revision checks as the host tool (one strict parser in asof.js): a bare date is
      // midnight UTC, an offset-less timestamp is UTC, an impossible or non-ISO value is refused, revision and asOf
      // cannot both be named, and a revision that is not a safe integer is refused rather than silently ignored.
      const hasAsOf = args?.asOf !== undefined && args?.asOf !== null;
      const hasRevision = args?.revision !== undefined && args?.revision !== null;
      const asOf = hasAsOf ? parseAsOfInstant(args.asOf) : undefined;
      // Coerce like the host tool's integer argument (a numeric string is accepted); anything else is refused rather
      // than silently ignored, so `revision: '1'` + `asOf` reaches the both-named error below. Booleans / arrays /
      // objects (and blank strings) are refused here instead of flowing through Number(...).
      let revision;
      if (hasRevision) {
        if (typeof args.revision === 'number') revision = args.revision;
        else if (typeof args.revision === 'string' && args.revision.trim().length > 0) revision = Number(args.revision);
        else throw new Error('revision must be an integer');
      }
      if (hasRevision && !Number.isSafeInteger(revision)) throw new Error('revision must be an integer');
      if (hasRevision && revision < 1) throw new Error('revision must be >= 1');
      if (asOf !== undefined && hasRevision) throw new Error('pass either revision or asOf, not both');
      const entry = asOf !== undefined
        ? store.getAsOf(id, asOf, { includeHistory: true })
        : store.get(id, {
            revision: hasRevision ? revision : undefined,
            includeHistory: true,
          });
      // An id from another project is not readable through this facade.
      if (!readScopeKeys(scopes).includes(readScopeOf(store, id))) {
        throw new Error('that memory belongs to another scope; pass the matching --cwd when starting this server');
      }
      const shown = entry.entry;
      if (shown === undefined) {
        return `No revision of ${id} was current at ${new Date(asOf).toISOString()} — it may have been written later, been deleted since, or the id was mistyped.`;
      }
      // Same origin line as the host's loci_get: the readable labels for the entry's provenance path (best effort — a
      // store mid-migration without a node table simply prints none). External agents judge applicability by the same
      // fact the host model sees; the old facade dropped the path entirely (8.6.15).
      attachPathLabels(store, [shown]);
      const origin = renderOrigin(shown);
      // In an as-of view a revision closed by a later edit was current then: say "superseded later", not plain
      // "superseded", and name the instant, so the historical answer cannot be read as the present state.
      const statusText = asOf !== undefined && (shown.status === 'superseded' || shown.status === 'deleted') ? `${shown.status} later` : shown.status;
      const lines = [`${shown.id}@${shown.revision} · ${shown.class ?? 'episode'} · ${statusText}${asOf !== undefined ? ` · as of ${new Date(asOf).toISOString()}` : ''}`, line(shown.title)];
      // 8.6.94: parity with the host's loci_get — when the entry was saved and how long it is valid. An external agent
      // judging whether a remembered fact still applies needs the same dates the host model sees; the facade printed
      // none of them before. Same wording and local date format as the host tool (formatDate).
      lines.push(`saved: ${formatDate(shown.recordedAt ?? shown.createdAt, true)}`);
      lines.push(`valid: ${formatDate(shown.validFrom)} → ${shown.validTo === null || shown.validTo === undefined ? 'now' : formatDate(shown.validTo)}`);
      // 8.6.93: an archived (set aside) entry keeps status `active`; recall, search and injection skip it, so an
      // external agent reading it by id must be told — same line shape as the host's loci_get (CLI `show` prints the
      // archived instant too). Live entries print nothing here. Host order: dates, archived, origin, pinned, flags.
      if (shown.archivedAt !== null && shown.archivedAt !== undefined) {
        lines.push(`archived: ${new Date(shown.archivedAt).toISOString()} — set aside: recall, search and injection skip it until a person restores it (panel Memory → Archive · POST /api/loci/archive · dsh-loci restore <id>)`);
      }
      if (origin !== '') lines.push(`from: ${origin}`);
      // 8.6.94: pinned state, same one-word line the host's loci_get prints before its flags block.
      if (shown.pinned === true) lines.push('pinned');
      // 8.6.90: same as the host's loci_get and the CLI `show` — an entry's stored flags, the redaction note, and the
      // withheld warning for quarantine flags (the gate is a flag, not a status, so `active` alone would mislead an
      // external agent reading a withheld entry by id). Clean entries print no extra line.
      const shownFlags = Array.isArray(shown.flags) ? shown.flags.filter((flag) => typeof flag === 'string' && flag.length > 0) : [];
      if (shownFlags.length > 0) lines.push(`flags: ${shownFlags.join(', ')}`);
      lines.push(...flagNotes(shown));
      // 8.6.94: tags and citation, same lines the host tool prints after its flags block. Whitespace is folded so a
      // legacy multi-line tag or source cannot forge an extra line in the facade's plain-text answer; an entry with
      // neither prints nothing here (clean entries keep the compact shape).
      if (Array.isArray(shown.tags) && shown.tags.length > 0) {
        lines.push(`tags: ${shown.tags.map((tag) => line(tag)).join(', ')}`);
      }
      if (typeof shown.sourceRef === 'string' && shown.sourceRef.length > 0) {
        lines.push(`source: ${line(shown.sourceRef)}`);
      }
      lines.push('', shown.body);
      const fields = renderClassFields(shown);
      if (fields.length > 0) lines.push('', ...fields);
      // Same procedure-tree view as the host tool (round 66): a current procedure read also shows the live branches
      // under the same goal (and marks interchangeable outcomes). Historical reads stay in their own instant.
      if (asOf === undefined && !hasRevision && (shown.class ?? 'episode') === 'procedure') {
        const branchLines = formatProcedureBranchLines(procedureBranchContext(store, shown, { scopeKeys: readScopeKeys(scopes) }));
        if (branchLines.length > 0) lines.push('', ...branchLines);
      }
      // 8.6.95: same as the host's loci_get — the evidence line names the recording session when one is stored, and a
      // multi-revision entry lists each revision under its count (`- r1 superseded <from>→<to> → <successor>`), so an
      // external agent can see how the memory evolved. Single-revision entries print neither the count nor bullets.
      const quote = shown.evidence?.quote;
      // 8.6.170 (round 219): fold the quote to one line like every other single-line label here; a stored newline
      // used to split the evidence line (the body block above stays multi-line).
      // 8.6.176 (round 225): fold the stored sourceSession label after the quote; Store.write keeps it raw and a newline
      // there split the evidence line and could forge a following label line in this facade's answer.
      if (typeof quote === 'string' && quote.length > 0) lines.push('', `evidence: “${line(quote)}”${shown.sourceSession ? ` (session ${line(shown.sourceSession)})` : ''}`);
      if (entry.history.length > 1) {
        lines.push('', `history: ${entry.history.length} revisions`);
        for (const revision of entry.history) {
          lines.push(`- r${revision.revision} ${revision.status} ${formatDate(revision.validFrom)}→${revision.validTo === null ? 'now' : formatDate(revision.validTo)}${revision.supersededBy ? ` → ${revision.supersededBy}` : ''}`);
        }
      }
      return lines.join('\n');
    }
    case 'loci_stats': {
      const stats = store.stats({ scopeKeys: readScopeKeys(scopes) });
      return [
        `entries: ${stats.heads} · revisions: ${stats.revisions} · withheld: ${stats.withheld}`,
        `store: ${stats.memoryRoot}`,
        `last injection: ${stats.lastInjection === null ? 'none' : `${stats.lastInjection.bytes} bytes`}`,
      ].join('\n');
    }
    case 'loci_write': {
      if (!allowWrite) throw new Error('this server is read-only; start it with --allow-write to propose memories');
      // 8.6.117: validate the remaining schema-shaped write inputs before any field checks or store.write. An unknown
      // scope used to fall back silently to workspace (a typo wrote the proposal into the wrong scope); an unknown
      // strength silently became hard; a non-array tags / entities value was dropped to []. All are tool errors now
      // (isError true) and nothing is written. The legacy `session` scope stays accepted and maps to workspace below;
      // absent / null keep their old defaults (workspace, hard, []). Array element handling is unchanged.
      const rawWriteScope = args?.scope;
      if (rawWriteScope !== undefined && rawWriteScope !== null && !['workspace', 'project', 'global', 'session'].includes(rawWriteScope)) {
        throw new Error('scope must be one of workspace, project, global');
      }
      const rawStrength = args?.strength;
      if (rawStrength !== undefined && rawStrength !== null && !['hard', 'soft', 'advisory'].includes(rawStrength)) {
        throw new Error('strength must be one of hard, soft, advisory');
      }
      for (const key of ['tags', 'entities']) {
        const value = args?.[key];
        if (value !== undefined && value !== null && !Array.isArray(value)) throw new Error(`${key} must be an array of strings`);
      }
      // Never fall back to `scopeKeys[0]`. With no scope requested that is
      // `session:unknown` — a key every MCP server on the machine shares and no Host
      // session ever reads, so proposals pooled in a scope the user could not see in the
      // panel's review tab. A facade has no session, so the honest default is the
      // workspace it is serving.
      const requested = requestedScope(args);
      const writeScope = requested === undefined || requested === 'session' ? 'workspace' : requested;
      const scopeKey = readScopeKeys(scopes, { scope: writeScope, includeGlobal: false })[0] ?? scopes.workspace;
      // An external client is grounded by what it can attest to: which client called, and the claim itself. It has
      // no session and no preset, so the provenance chain says `unknown` rather than inventing a machine or an agent —
      // a guessed ancestor is worse than a missing one, because the path is meant to be trusted without descending.
      const client = String(args?.client ?? process.env.DSH_LOCI_MCP_CLIENT ?? 'external-mcp');
      // Same rules as loci_record: each class states what it must supply and refuses rather than filling in a default.
      // The old facade sent the retired `kind` (ignored by the store, so every write landed as an episode) and no
      // evidence at all; a client asking for a procedure silently got an episode.
      const cls = requestedWriteClass(args);
      // 8.6.175 (round 224): a boundary's explicit exceptions were readable through this facade (loci_get prints them)
      // but this write facade had no `exceptions` input, so a client passing the key had it silently dropped. Accept the
      // same shape and limits as the host tools: an array of single-line strings, trimmed, non-empty, 1..300 characters,
      // at most 20 items, de-duplicated in first-seen order; absent / null / [] mean no exceptions; only a boundary takes
      // it. The store's assertSingleLineExceptions still refuses CR/LF inside an item and nothing is written then.
      const rawExceptions = args?.exceptions;
      if (cls !== 'boundary' && rawExceptions !== undefined && rawExceptions !== null) {
        throw new Error('exceptions can only be set on a boundary');
      }
      let boundaryExceptions;
      if (cls === 'boundary' && rawExceptions !== undefined && rawExceptions !== null) {
        if (!Array.isArray(rawExceptions)) throw new Error('exceptions must be an array of strings');
        if (rawExceptions.length > 20) throw new Error('exceptions must have at most 20 items');
        boundaryExceptions = [];
        for (const item of rawExceptions) {
          if (typeof item !== 'string') throw new Error('exceptions must be an array of strings');
          const trimmed = item.trim();
          if (trimmed.length === 0 || trimmed.length > 300) throw new Error('exceptions items must be 1..300 characters');
          if (!boundaryExceptions.includes(trimmed)) boundaryExceptions.push(trimmed);
        }
      }
      const text = (value) => (typeof value === 'string' ? value.trim() : '');
      const title = text(args?.title);
      const body = text(args?.body);
      const evidence = text(args?.evidence);
      if (title.length === 0) throw new Error('title is required');
      if (body.length === 0) throw new Error('body is required');
      if (evidence.length === 0) throw new Error('evidence is required: an external proposal without an observation cannot be judged');
      let fields = {};
      if (cls === 'episode') {
        for (const key of ['situation', 'attempt', 'outcome', 'next']) {
          if (text(args?.[key]).length === 0) {
            throw new Error(`an episode needs ${key}: without it the entry records that something happened but not what`);
          }
        }
        fields = { whenCondition: text(args.situation), attempt: text(args.attempt), outcome: text(args.outcome), next: text(args.next) };
      } else if (cls === 'procedure') {
        const steps = Array.isArray(args?.steps)
          ? args.steps.filter((step) => typeof step === 'string' && step.trim().length > 0).map((step) => step.trim())
          : [];
        if (steps.length === 0) throw new Error('a procedure needs steps');
        const goal = text(args?.goal);
        if (goal.length === 0) throw new Error('a procedure needs goal');
        const outcomeKey = text(args?.outcomeKey);
        if (outcomeKey.length === 0) throw new Error('a procedure needs outcomeKey: the observable end state');
        const verifyCmd = text(args?.verifyCmd);
        if (verifyCmd.length === 0) throw new Error('a procedure needs verifyCmd: a procedure nobody can re-run is a story about the past');
        fields = { goal, outcomeKey, steps, verifyCmd, whenCondition: text(args?.when) || null };
      } else {
        const constraint = text(args?.constraint);
        if (constraint.length === 0) throw new Error('a boundary needs constraint: the rule itself, stated as must or must-not');
        fields = { strength: rawStrength ?? 'hard', whenCondition: constraint, ...(boundaryExceptions === undefined ? {} : { exceptions: boundaryExceptions }) };
      }
      // The provenance chain is the one every other writer uses (user → device → agent → workspace → leaf), with the
      // external MCP client as the leaf. The old hand-written path had a doubled `workspace:` segment and passed no
      // node chain, so the provenance tree stayed empty and from: lines had nothing to resolve.
      const chain = resolveChain({
        origin: { kind: 'client', key: mcpClient.key, label: mcpClient.label },
        workspaceKey: scopes.workspace,
        workspaceLabel: scopes.labels?.workspace ?? scopes.workspace,
      });
      const result = store.write({
        class: cls,
        scope: writeScope,
        scopeKey,
        scopeLabel: scopes.labels?.[writeScope] ?? 'mcp',
        title,
        body,
        ...fields,
        evidence: { quote: evidence },
        tags: Array.isArray(args?.tags) ? args.tags : [],
        entities: Array.isArray(args?.entities) ? args.entities : [],
        trustSource: 'tool',
        status: 'active',
        flags: ['imported'],
        lineage: { derivesFrom: { kind: 'mcp', client, clientLabel: mcpClient.label } },
        path: chain.path,
        nodeId: chain.nodeId,
        provenance: chain.chain,
      });
      const stored = `stored ${result.entry.id} as ${result.entry.class ?? cls} · ${result.entry.status} (via ${client})${result.deduplicated === true ? ' · identical entry already present' : ''}`;
      // 8.6.178 (round 227): an external caller that proposed a boundary with exceptions gets the same folded
      // confirmation of what was stored that the host tools print (8.6.177). Boundaries without exceptions, episodes
      // and procedures keep exactly the single stored line they returned before.
      // 8.6.179 (round 228): also tell the caller what the store actually kept — a withheld proposal stays status
      // active but is excluded from recall/search/injection, and a credential-like string is redacted before storage.
      // Same notes as loci_get, after the stored/exceptions lines; clean entries keep exactly the old single line.
      const reply = [stored];
      const confirmed = boundaryExceptionsLabel(result.entry);
      if (confirmed !== '') reply.push(confirmed);
      reply.push(...flagNotes(result.entry));
      return reply.join('\n');
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

/** Send one JSON-RPC message. */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const text = line.trim();
  if (text.length === 0) return;
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  const { id, method, params } = request;
  const isNotification = id === undefined || id === null;
  void (async () => {
    try {
      if (method === 'initialize') {
        // The client names itself during the handshake. It was being ignored, so every external write landed as
        // `session:unknown` — an author nobody could identify, which is the one thing a self-writing store must not
        // have. `clientInfo` is optional in the spec; a client that omits it is recorded as an unnamed MCP client.
        const info = params?.clientInfo ?? {};
        const name = typeof info.name === 'string' && info.name !== '' ? info.name : 'unnamed-mcp-client';
        const version = typeof info.version === 'string' && info.version !== '' ? info.version : 'unknown';
        mcpClient = { key: `${name}@${version}`, label: `${name} ${version} via MCP` };
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'loci', version: PACKAGE_VERSION },
          },
        });
        return;
      }
      if (method === 'notifications/initialized' || method === 'shutdown' || method === 'exit') {
        if (method === 'exit') process.exit(0);
        if (!isNotification) send({ jsonrpc: '2.0', id, result: null });
        return;
      }
      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }
      if (method === 'tools/call') {
        const name = String(params?.name ?? '');
        const text = await callTool(name, params?.arguments ?? {});
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } });
        return;
      }
      if (method === 'resources/list') {
        send({ jsonrpc: '2.0', id, result: { resources: [] } });
        return;
      }
      if (method === 'prompts/list') {
        send({ jsonrpc: '2.0', id, result: { prompts: [] } });
        return;
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true },
      });
    }
  })();
});

rl.on('close', () => {
  store.close();
  process.exit(0);
});

process.stderr.write(`loci mcp: ${allowWrite ? 'write' : 'read-only'} facade · ${paths.db}\n`);

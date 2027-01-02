/**
 * Hybrid retrieval: full-text + entity graph + optional vectors, ranked in
 * process.
 *
 * Why the ranking is not SQL: FTS5's `bm25()` (and any `ORDER BY` over an FTS
 * result) scores every matching row before applying LIMIT. At 10,000 entries a
 * single query cost ~900 ms — 4.5x the whole latency budget. This module
 * therefore uses FTS5 only to *find* candidates (cheap, bounded), fetches a
 * bounded set of rows, and scores them in JavaScript where the cost is
 * proportional to the candidates, not the corpus.
 *
 * Honesty contract:
 * - `total` is the size of the ranked, pageable result; pagination can deliver
 *   every row it counts.
 * - `matchedTotal` is exact when the full-text window was not filled; when it
 *   is filled the field is `null` and `partial` is true, because an exact
 *   count of a common term is the one query here that cannot be bounded.
 *   Nothing is reported as complete when it is not.
 * @module dsh-loci/store/search
 */
import { createHash } from 'node:crypto';
import { blobToVector, cosine } from './embedding.js';
import { positionOf } from './axis.js';
import { buildQueryPlan, makeSnippet, normalizeText } from './tokenize.js';
import { numericInput } from '../numeric.js';

/** How many full-text candidates to pull. */
const FTS_WINDOW = 400;

/** How many recent entries to consider for the recency signal. */
const RECENT_WINDOW = 400;

/** How many ranked candidates a response can page through. */
const RANK_WINDOW = 600;

/** Most entity rows one query may expand. */
const ENTITY_WINDOW = 40;
/** Most embeddings to compare when the vector channel is doing recall rather than re-ranking. */
const MAX_VECTOR_SCAN = 5000;

/** Snippet sizes by requested detail level. */
const DETAIL_CHARS = Object.freeze({ snippet: 240, overview: 800, full: 8192 });

/** Milliseconds in a day. */
const DAY = 86_400_000;
/**
 * English function words that are never evidence on their own in a mixed-language query. The store-frequency hub
 * rule already covers words that dominate this store, but most memories here are Chinese, so "the"/"how"/"to"
 * can be far below 15% and still carry no topic. A bilingual question is admitted on its word tokens only when at
 * least one non-hub, non-function word matches (see the admission rule in search()).
 */
const EN_FUNCTION_WORDS = new Set(['a', 'an', 'the', 'and', 'or', 'but', 'if', 'then', 'so', 'of', 'to', 'in', 'on', 'at', 'by', 'for', 'with', 'from', 'into', 'about', 'as', 'is', 'are', 'was', 'were', 'be', 'been', 'being', 'am', 'do', 'does', 'did', 'done', 'have', 'has', 'had', 'can', 'could', 'will', 'would', 'shall', 'should', 'may', 'might', 'must', 'this', 'that', 'these', 'those', 'it', 'its', 'i', 'you', 'we', 'they', 'he', 'she', 'me', 'my', 'your', 'our', 'their', 'what', 'how', 'why', 'when', 'where', 'which', 'who', 'whom', 'whose', 'not', 'no', 'yes', 'ok', 'okay', 'please', 'just', 'also', 'very', 'too', 'any', 'some', 'all', 'more', 'most', 'there', 'here', 'than', 'up', 'out', 'off', 'over', 'again']);
/** MU distance at which recency credit has fallen to 1/e. Uncalibrated, like the band edges. */
const MU_RECENCY_SCALE = 50;

/**
 * Encode a pagination cursor.
 * @param state - `offset` and `hash`.
 * @returns a URL-safe token.
 */
export function encodeCursor(state) {
  return Buffer.from(JSON.stringify({ v: 1, o: state.offset, h: state.hash }), 'utf8').toString('base64url');
}

/**
 * Decode a pagination cursor.
 * @param token - token from a previous page.
 * @returns `{offset, hash}` or undefined when malformed.
 */
export function decodeCursor(token) {
  if (typeof token !== 'string' || token.length === 0) return undefined;
  try {
    const parsed = JSON.parse(Buffer.from(token, 'base64url').toString('utf8'));
    if (parsed?.v !== 1 || !Number.isSafeInteger(parsed.o) || parsed.o < 0 || typeof parsed.h !== 'string') return undefined;
    return { offset: parsed.o, hash: parsed.h };
  } catch {
    return undefined;
  }
}

/**
 * Stable hash of everything that changes the result set.
 * @param request - normalized search request.
 * @returns a hex digest.
 */
function queryHash(request) {
  const parts = [
    normalizeText(request.query),
    [...request.scopeKeys].sort().join(','),
    // The partition is part of the identity of a result set: two searches whose only difference is which subtrees they
    // looked in must not share a cached answer.
    [...(request.within ?? [])].sort().join(','),
    [...(request.excluding ?? [])].sort().join(','),
    [...request.statuses].sort().join(','),
    [...(request.kinds ?? [])].sort().join(','),
    [...(request.classes ?? [])].sort().join(','),
    [...(request.tags ?? [])].sort().join(','),
    request.asOf ?? '',
    // Whether archived / quarantined rows belong to this result set: toggling either changes the rows a cursor walks.
    request.includeArchived === true ? 'archived' : '',
    request.includeQuarantined === true ? 'quarantined' : '',
    // 8.6.190: an explicitly empty read set is a different result set (none) from the omitted whole-tree default.
    // Appended only for closed requests, so cursor hashes for every existing open/omitted request stay unchanged.
    ...(request.scopeKeysClosed === true ? ['scopeKeysClosed'] : []),
    // 8.6.191: a supplied non-empty `within` with no usable node id is closed, not the whole tree. Only closed
    // requests get the marker, so existing cursor hashes stay unchanged.
    ...(request.withinClosed === true ? ['withinClosed'] : []),
    // 8.6.192: a non-empty classes/kinds list with no usable entry is closed, not "every class".
    ...(request.classFilterClosed === true ? ['classFilterClosed'] : []),
    // 8.6.193: closed statuses/tags lists are closed result sets, distinct from the open default.
    ...(request.statusesClosed === true ? ['statusesClosed'] : []),
    ...(request.tagsClosed === true ? ['tagsClosed'] : []),
  ];
  return createHash('sha1').update(parts.join('\u0000'), 'utf8').digest('hex').slice(0, 16);
}

/**
 * The provenance partition: which parts of the tree to look in, and which to leave out.
 *
 * **Recall is the boundary.** Nothing is hidden from a reader by the system; the reader narrows when it has a reason,
 * and the narrowing is expressed in the same currency as the memory itself — a place in the tree. `within` unions the
 * named subtrees, `excluding` subtracts from the result. Together that is set algebra: (union of within) minus (union
 * of excluding), with "everything" as the default when neither is given.
 *
 * Matching is `substr(path, 1, n) = prefix` rather than `LIKE prefix%`, because a node key may legitimately contain
 * `%` and `_` — a Windows path in a workspace key, for one — and a wildcard there would silently widen the subtree.
 *
 * Rows with no path at all (written before the tree existed, or by a caller that could not attest to provenance) are
 * never *included* by `within`, because claiming they belong to a subtree would be inventing an ancestor. They are not
 * excluded by `excluding` either: they are simply outside the region being subtracted.
 *
 * 8.6.191: a supplied non-empty `within` whose entries are all unusable (non-string or empty) matches nothing
 * (`1 = 0`) instead of falling back to the whole-tree default. An empty `within: []` still means no partition; an
 * unusable `excluding` list subtracts nothing because exclusion cannot widen.
 *
 * @param base - normalized request.
 * @param alias - table alias for `memory`.
 * @returns `{sql, params}` for the partition alone, or `{sql: '1=1', params: []}` when neither bound is set.
 */
function partitionSql(base, alias = 'm') {
  const suppliedWithin = Array.isArray(base.within) ? base.within : [];
  const within = suppliedWithin.filter((id) => typeof id === 'string' && id !== '');
  const excluding = (Array.isArray(base.excluding) ? base.excluding : []).filter(
    (id) => typeof id === 'string' && id !== '',
  );
  const clauses = [];
  const params = [];

  // A node matches when it appears anywhere in the chain, not only at the root.
  //
  // The path is root-first — `user:u/device:d/agent:a/workspace:w/session:s/` — so an ancestor such as `user:u` is a
  // prefix while a leaf such as `session:s` is a suffix. The single form that covers every position is a segment
  // search over the slash-delimited chain; the root-prefix form is kept alongside it because that one can use the
  // index on `path`, and naming an ancestor is the common case.
  const subtree = (ids) => {
    const clauses = [];
    for (const id of ids) {
      const node = id.endsWith('/') ? id.slice(0, -1) : id;
      const prefix = `${node}/`;
      clauses.push(`(substr(COALESCE(${alias}.path, ''), 1, ?) = ? OR instr('/' || COALESCE(${alias}.path, ''), ?) > 0)`);
      params.push(prefix.length, prefix, `/${node}/`);
    }
    return `(${clauses.join(' OR ')})`;
  };

  if (within.length > 0) clauses.push(subtree(within));
  else if (suppliedWithin.length > 0) clauses.push('1 = 0');
  if (excluding.length > 0) clauses.push(`NOT ${subtree(excluding)}`);
  if (clauses.length === 0) return { sql: '1=1', params: [] };
  return { sql: clauses.join(' AND '), params };
}

/**
 * The SQL predicate shared by every candidate query.
 * @param base - normalized request.
 * @param alias - table alias for `memory`.
 * @returns `{sql, params}`.
 */
/**
 * The count query for entries the quarantine gate removed.
 *
 * Built from the same filter list with the gate replaced by its own complement, so the count answers exactly "how many entries
 * would have been considered if not for this gate" and nothing else.
 * @returns SQL and params, or undefined when the caller asked to include them.
 */
function quarantinedCountSql(alias, parts, params, quarantineCondition, including) {
  if (including) return undefined;
  const without = parts.filter((part) => part !== `NOT ${quarantineCondition}`);
  return {
    sql: without.length === 0 ? quarantineCondition : `${without.join(' AND ')} AND ${quarantineCondition}`,
    params: [...params],
  };
}

function filterSql(base, alias = 'm') {
  const partition = partitionSql(base, alias);
  const parts = [];
  let withheldSql;
  const params = [];
  // Two independent narrowing filters. The provenance partition (`within` / `excluding`) names places in the tree;
  // `scopeKeys` is the legacy coarse scope. When both are present the result is their intersection: naming a subtree
  // must never widen what the caller's scope already restricts (8.6.8). A caller that supplies no scopeKeys searches
  // the whole tree by default, so a bare `within` still acts as the partition it always was. An explicitly empty
  // `scopeKeys` array is not the same thing (8.6.190): it says this caller reads no scope, so nothing matches even
  // when `within` names a subtree.
  if (partition.sql !== '1=1') {
    parts.push(partition.sql);
    params.push(...partition.params);
  }
  if (base.scopeKeysClosed === true) parts.push('1 = 0');
  // 8.6.194: the normalized request records a closed `within` / class filter explicitly, so the listing branch
  // (which receives the normalized arrays) still closes for a non-array or all-unusable `within` / `classes` / `kinds`.
  if (base.withinClosed === true) parts.push('1 = 0');
  if (base.scopeKeys.length > 0) {
    parts.push(`${alias}.scope_key IN (${base.scopeKeys.map(() => '?').join(', ')})`);
    params.push(...base.scopeKeys);
  }
  // The status column is anachronistic for a past query: it records the entry's lifecycle *now*, and a revision that has since
  // been superseded keeps `status = 'superseded'` forever. Asking "what was current then" is answered by the temporal predicate
  // below, so this filter is skipped when `asOf` is set — otherwise time travel silently returns only the newest revision, which
  // looks authoritative and answers a question about the past with the present.
  if (base.asOf === undefined) {
    // 8.6.193: an empty usable statuses list matches nothing explicitly (an empty IN list used to work in SQLite by
    // accident; `1 = 0` keeps the intent readable and portable).
    if (base.statuses.length === 0) parts.push('1 = 0');
    else {
      parts.push(`${alias}.status IN (${base.statuses.map(() => '?').join(', ')})`);
      params.push(...base.statuses);
    }
  } else if (base.statusesClosed === true || base.statuses.length === 0) {
    // 8.6.261 (round 316): a closed statuses filter still closes an as-of listing. The status column is the present
    // lifecycle and is skipped for as-of queries, but "no usable statuses" is not a lifecycle value: it says the
    // caller named no result set. `listRecent()` (empty query) reaches filterSql() directly, so without this branch
    // search(store, {query:'', statuses: [], asOf: T}) returned every as-of row while the same closed filter on a
    // non-empty query (early return) or without asOf returned 0. Observed: 2 rows returned with statuses [], [''],
    // [null] or the non-array 'active' next to asOf, while within/class/tags closures already returned 0.
    parts.push('1 = 0');
  }
  // Archived entries are deliberately out of the way, so recall does not return them. They are not hidden — `loci_get`
  // reads one by id and the panel lists them — because "I know this exists and I am not using it" is a state a person
  // chose, not a fact to erase. In an as-of view the archive instant is compared with `asOf`: an entry archived later
  // was still in use then (Z.40 review fix). An entry archived and later unarchived has its closed gap recorded in
  // memory_absence (schema v23): an instant inside that gap was not archived-yet — it was archived then — so the as-of
  // view excludes it too; otherwise unarchiving would resurrect the archived interval.
  if (base.includeArchived !== true) {
    if (base.asOf !== undefined) {
      parts.push(
        `(${alias}.archived_at IS NULL OR ${alias}.archived_at > ?) AND NOT EXISTS (SELECT 1 FROM memory_absence gap WHERE gap.id = ${alias}.id AND gap.kind = 'archived' AND gap.start_at <= ? AND gap.end_at > ?)`,
      );
      params.push(base.asOf, base.asOf, base.asOf);
    } else {
      parts.push(`${alias}.archived_at IS NULL`);
    }
  }

  // Optional class filter (`episode` / `boundary` / `procedure`). It runs before the withheld count is derived, so
  // the withheld count is scoped to the class the caller asked for. `classes` is the surviving taxonomy; the older
  // `kinds` key from the HTTP routes is mapped onto the same `m.class` column (schema v20 dropped memory.kind; Store.list()
  // already maps kinds → m.class the same way). Z.40 review fix: kinds used to emit m.kind IN (...) and crash.
  let classFilterClosed = base.classFilterClosed === true;
  for (const key of ['kinds', 'classes']) {
    const supplied = Array.isArray(base[key]) ? base[key] : [];
    const requested = supplied.filter((c) => typeof c === 'string' && c !== '');
    if (requested.length > 0) {
      parts.push(`${alias}.class IN (${requested.map(() => '?').join(', ')})`);
      params.push(...requested);
    } else if (supplied.length > 0) classFilterClosed = true;
  }
  if (classFilterClosed) parts.push('1 = 0');

  // Instruction-shaped text and index echoes are withheld, and this is the only gate left.
  //
  // It used to be the disputed status. The status said something about the memory; the real fact is about the words —
  // they read like an order — and the sanitiser records that as a flag. Consulting the flag keeps the protection and
  // gains what a status never had: the flag travels with the entry, so a reader can be told why it was withheld.
  // The quarantine gate, and the count of what it withheld.
  //
  // Naming the count is the point of option C: a caller that cannot see withheld entries cannot tell an empty store from
  // one whose entries the gate is holding back. `withheld` is returned even when the caller asks for nothing else, so
  // the absence is never invisible. Note (8.6.85 comment correction): the count is taken over the structured filter
  // only — scope / class / as-of / status — NOT over the query text; search is hybrid (lexical + entity + vector +
  // admission), so "matched this query but withheld" is not what the number means.
  const quarantineCondition =
    `(COALESCE(${alias}.flags, '[]') LIKE '%"instruction-like"%'` +
    ` OR COALESCE(${alias}.flags, '[]') LIKE '%"index-echo"%')`;
  if (base.includeQuarantined !== true) {
    parts.push(`NOT ${quarantineCondition}`);
  }
  if (base.asOf !== undefined) {
    // Deleted-later rows: soft delete writes status='deleted' and deleted_at without closing valid_to, so the as-of
    // predicate has to compare deleted_at with the instant; otherwise a deleted entry answers past queries forever.
    // A deletion that has since been restored lives in memory_absence as a closed gap (schema v23): an instant inside a
    // deleted gap had no current row even though the entry came back later, so restored entries do not resurrect it.
    parts.push(
      `${alias}.valid_from <= ? AND (${alias}.valid_to IS NULL OR ${alias}.valid_to > ?) AND ${alias}.recorded_at <= ? AND (${alias}.deleted_at IS NULL OR ${alias}.deleted_at > ?) ` +
        `AND NOT EXISTS (SELECT 1 FROM memory_absence gap WHERE gap.id = ${alias}.id AND gap.kind = 'deleted' AND gap.start_at <= ? AND gap.end_at > ?)`,
    );
    params.push(base.asOf, base.asOf, base.asOf, base.asOf, base.asOf, base.asOf);
  } else {
    // 8.6.243 (round 298): the present-time predicate is the whole event-time interval [valid_from, valid_to) — an
    // entry whose valid_from is still in the future has not started yet, matching the as-of predicate above.
    parts.push(`(${alias}.valid_from <= ? AND (${alias}.valid_to IS NULL OR ${alias}.valid_to > ?))`);
    params.push(base.now, base.now);
  }
  // Derived after every structured filter (including the as-of/deleted predicate), so it counts exactly the withheld
  // rows those filters admit — not a query-match count (see the 8.6.85 note at the quarantine gate above). Z.40 review
  // fix: it used to snapshot `parts` before as-of filters.
  withheldSql = quarantinedCountSql(alias, parts, params, quarantineCondition, base.includeQuarantined === true);
  return { sql: parts.join(' AND '), params, withheldSql };
}

/** One row hydrated for scoring. */
const ROW_COLUMNS =
  // `class` is here because the hit carries it: a result the panel cannot classify falls into "Other" and its class chip says nothing.
  // 8.6.91: `flags` travels with the hit too. A `secret-redacted` entry is otherwise indistinguishable from a clean
  // one on every search surface; the renderers (CLI search, MCP loci_search, /loci search) can now say that a
  // credential-like value was removed before storage. Additive: JSON consumers that ignore the field are unaffected.
  'm.ord, m.id, m.revision, m.scope, m.scope_key, m.scope_label, m.class, m.title, m.body, m.tags, m.aliases, m.path, m.status, m.valid_from, m.valid_to, m.recorded_at, m.updated_at, m.pinned, m.flags';

/**
 * Full-text candidates, in index order, bounded.
 * @returns `{rows, matchedTotal}`.
 */
function fullTextCandidates(store, base, limit) {
  const plan = base.plan;
  if (plan.match.length === 0) return { rows: [], matchedTotal: 0 };
  const filter = filterSql(base);
  const rows = store.db
    .prepare(
      `SELECT ${ROW_COLUMNS}
       FROM memory_fts
       CROSS JOIN memory m ON m.ord = memory_fts.rowid
       WHERE memory_fts MATCH ? AND ${filter.sql}
       LIMIT ?`,
    )
    .all(plan.match, ...filter.params, limit);
  // The exact match count is the one query in this module that cannot be
  // bounded: counting a common bigram's postings with the scope join cost
  // ~100 ms at 10k entries. When the window is full the honest answer is
  // "more than the window", which the caller reports as partial.
  const matchedTotal = rows.length < limit ? rows.length : null;
  return { rows, matchedTotal };
}

/**
 * Recent head rows, newest first, through the tier index.
 * @returns rows.
 */
function recentCandidates(store, base, limit) {
  const filter = filterSql(base);
  return store.db
    .prepare(`SELECT ${ROW_COLUMNS} FROM memory m WHERE ${filter.sql} ORDER BY m.created_at DESC, m.ord DESC LIMIT ?`)
    .all(...filter.params, limit);
}

/**
 * Entity-expanded candidates and their hit counts.
 * @returns `{rows, hits}` where `hits` maps id to matched-entity count.
 */
function entityCandidates(store, base) {
  if (base.scopeKeysClosed === true) return { rows: [], hits: new Map() };
  const tokens = base.plan.tokens.filter((token) => token.length >= 2).slice(0, 12);
  if (tokens.length === 0) return { rows: [], hits: new Map() };
  const scopeMarks = base.scopeKeys.map(() => '?').join(', ');
  const nameMarks = tokens.map(() => 'norm_name LIKE ?').join(' OR ');
  // An entity linked to more than 5% of the store names a category, not a
  // subject. Expanding it would return the whole store and cost the aggregation
  // over every link, so it is skipped before the join.
  // 8.6.251 (round 306): count the entity's links to *currently live/injectable* entries, not entity.link_count.
  // That counter is the number of memory_entity rows (one per revision, plus rows for deleted/superseded heads),
  // so one entry edited past the 50-link floor disabled its own entity channel even with a single live revision, and
  // a purged entity kept its old count. Measure what the cap is about: live entries reachable through the entity.
  const total = Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get()?.n ?? 0);
  const maxLinks = Math.max(50, Math.ceil(total * 0.05));
  const liveLinksSql =
    `(SELECT COUNT(*) FROM memory_entity me` +
    ` JOIN memory_head h ON h.ord = me.ord JOIN memory m ON m.ord = me.ord` +
    ` WHERE me.entity_id = entity.id AND h.status = 'active' AND m.deleted_at IS NULL AND m.archived_at IS NULL` +
    ` AND m.valid_from <= ? AND (m.valid_to IS NULL OR m.valid_to > ?)` +
    ` AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'` +
    ` AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%')`;
  const entities = store.db
    .prepare(
      `SELECT id FROM (
         SELECT entity.id AS id, ${liveLinksSql} AS live_links
         FROM entity
         WHERE entity.scope_key IN (${scopeMarks}) AND (${nameMarks})
       ) WHERE live_links <= ?
       ORDER BY live_links ASC LIMIT ?`,
    )
    // Parameter order follows the SQL text: the correlated count in the SELECT list comes first, then the scope and
    // name filters, then the ceiling and the entity window.
    .all(base.now, base.now, ...base.scopeKeys, ...tokens.map((token) => `%${token}%`), maxLinks, ENTITY_WINDOW);
  if (entities.length === 0) return { rows: [], hits: new Map() };
  const filter = filterSql(base);
  const entityMarks = entities.map(() => '?').join(', ');
  const links = store.db
    .prepare(
      `SELECT ${ROW_COLUMNS}, COUNT(*) AS hits
       FROM memory_entity me
       JOIN memory m ON m.ord = me.ord
       WHERE me.entity_id IN (${entityMarks}) AND ${filter.sql}
       GROUP BY m.id ORDER BY hits DESC LIMIT ?`,
    )
    .all(...entities.map((entity) => entity.id), ...filter.params, FTS_WINDOW);
  const hits = new Map();
  for (const row of links) hits.set(row.id, Number(row.hits));
  return { rows: links, hits };
}

/**
 * Cosine similarity over the stored embeddings of the candidate ids.
 * @returns `{scores: Map<id, number>, rows: []}`.
 */
async function vectorCandidates(store, base, candidates) {
  const channel = base.channel;
  const scores = new Map();
  if (channel === undefined || !channel.available()) return { scores };
  const queryVector = await channel.embed([base.query]);
  if (queryVector === undefined || queryVector.length === 0) return { scores };
  const target = queryVector[0];
  const ids = candidates.map((row) => row.id);

  // Two modes, because re-ranking and recall are different jobs.
  //
  // Given candidate ids, this re-ranks the lexically-found entries — cheap, and it improves ordering.
  // Given *no* ids, it searches every vector in scope, which is what makes the channel able to answer
  // a question that shares no words with the stored sentence. Until this fallback existed the channel
  // could only reorder lexical hits, so it could never fix the paraphrase miss it was configured for;
  // a test that asks a wordless question would have found nothing with the channel on.
  let rows;
  if (ids.length === 0) {
    // Vector-only recall must obey the same filters as every other channel: legacy scope ∩ within/excluding, status /
    // as-of temporal + deleted_at, archived, quarantine gate, and class. It also needs the full row shape so a hit can be
    // hydrated with its real revision/class/provenance (the old partial SELECT re-fetched rows by id and produced
    // revision NaN, class null, status undefined, while its hand-written WHERE ignored within/excluding, class, archive,
    // quarantine and as-of). Embeddings exist for rows indexed while head; an as-of instant selects only rows whose
    // embedding exists AND whose temporal predicates hold, so a historical revision without an embedding is simply not
    // vector-recalled (better than answering with the present head).
    const filter = filterSql(base, 'm');
    rows = store.db
      .prepare(
        `SELECT ${ROW_COLUMNS}, e.vec FROM embedding e JOIN memory m ON m.ord = e.ord
          WHERE e.model = ? AND ${filter.sql}
          LIMIT ?`,
      )
      .all(channel.model, ...filter.params, MAX_VECTOR_SCAN);
  } else {
    // 8.6.253 (round 308): score each candidate by the embedding stored for THAT revision (`e.ord IN (ords)`),
    // not by every revision the same id has ever had (`m.id IN (ids)`). An update leaves the previous revision's
    // embedding in the table, so looking up by id re-ranked the new head against its old text: it could be admitted
    // through the vector channel by the embedding of a superseded revision even when the current head's own
    // embedding does not match (and an older revision's higher score was never overwritten by the new one).
    // Exact ords keep an as-of query scoring the historical revision it selected and a present-time query scoring
    // the current head only.
    const ords = candidates.map((row) => Number(row.ord)).filter((ord) => Number.isSafeInteger(ord));
    rows = ords.length === 0 ? [] : store.db
      .prepare(
        `SELECT e.ord, e.vec, m.id FROM embedding e JOIN memory m ON m.ord = e.ord
          WHERE e.model = ? AND e.ord IN (${ords.map(() => '?').join(', ')})`,
      )
      .all(channel.model, ...ords);
  }

  for (const row of rows) {
    const score = cosine(target, blobToVector(row.vec));
    if (score >= channel.minScore) scores.set(row.id, score);
  }
  return { scores, recalled: ids.length === 0, rows: ids.length === 0 ? rows : [] };
}

/**
 * Score one candidate in process.
 *
 * Two different signals, because Chinese and English fail differently:
 * - **Latin/word tokens** score on partial overlap (title ×2, body ×1).
 * - **A CJK run of 3+ characters** is only admitted when *every* bigram of the
 *   run occurs, which is the cheap equivalent of the FTS phrase match. Without
 *   that rule a query like `路径断言` also admits a note that happens to
 *   contain `路径` and `断言` in unrelated clauses.
 *
 * @param row - hydrated memory row.
 * @param plan - query plan.
 * @returns `{score, runHit, coverage}`.
 */
export function lexicalDetail(row, plan) {
  const title = String(row.title ?? '').toLowerCase();
  // **Aliases and tags are searchable text, not decoration.**
  //
  // The full-text index has always included them — `#insertRevision` builds it from title + body + tags + aliases —
  // so a raw MATCH would find the row. But admission and scoring looked only at title and body, so the candidate was
  // recalled by the index and then thrown away: a rewritten entry kept its old title as an alias and became
  // unfindable by exactly the words that used to work. The acceptance criterion "old keywords still find the new
  // entry" was therefore false end to end while looking correct at the index.
  const tags = Array.isArray(row.tags) ? row.tags.join(' ').toLowerCase() : String(row.tags ?? '').toLowerCase();
  const aliasText = (() => {
    const raw = row.aliases;
    if (Array.isArray(raw)) return raw.join(' ').toLowerCase();
    if (typeof raw === 'string' && raw !== '') {
      try {
        const parsed = JSON.parse(raw);
        return Array.isArray(parsed) ? parsed.join(' ').toLowerCase() : '';
      } catch {
        return '';
      }
    }
    return '';
  })();
  // Scored below the title and the body: an alias is evidence that this entry used to be about the query, not that it
  // is about it now, so it should admit and rank the row without letting old wording outrank current wording.
  const secondary = `${aliasText} ${tags}`;
  const body = String(row.body ?? '').toLowerCase();
  // Word tokens are scored before CJK bigrams. In a mixed query a Chinese sentence alone yields ten-plus bigrams
  // that filled the whole 12-slot slice, so Latin technical terms — the strongest evidence in a question like
  // "PowerShell 里写 $pid = Get-Content web.pid 为什么没赋上值" — were never scored and the target, though
  // admitted, scored 0.000. Pure-CJK and word-only queries keep exactly the order they had before.
  const scoredWordTokens = plan.tokens.filter((token) => token.length >= 2 && /^[a-z0-9_]+$/.test(token));
  const scoredCjkTokens = plan.tokens.filter((token) => token.length >= 2 && !/^[a-z0-9_]+$/.test(token));
  const tokens = [...scoredWordTokens, ...scoredCjkTokens].slice(0, 12);
  const runs = (plan.runs ?? []).filter((run) => run.length >= 3);
  // Word (Latin/digit) tokens are evaluated on their own, not only as part of the 12-token slice above.
  // A mixed bilingual question ("DSH 插件 engines.dsh 版本门禁 semver 怎么判") is full of CJK bigrams from
  // filler words; without this a row matching every topical Latin word could still fail CJK-span admission.
  const isHubToken = typeof plan.hub === 'function' ? plan.hub : () => false;
  const latinTokens = [...new Set((plan.latinTokens ?? plan.tokens.filter((token) => /^[a-z0-9_]+$/.test(token))).filter((token) => /^[a-z0-9_]+$/.test(token) && token.length >= 2))];
  let latinMatched = 0;
  let latinStrongMatched = 0;
  let latinStrongTokens = 0;
  for (const token of latinTokens) {
    const strong = isHubToken(token) === false && EN_FUNCTION_WORDS.has(token) === false;
    if (strong) latinStrongTokens += 1;
    if (title.includes(token) || body.includes(token) || secondary.includes(token)) {
      latinMatched += 1;
      if (strong) latinStrongMatched += 1;
    }
  }
  let score = 0;
  let matched = 0;
  for (const token of tokens) {
    if (title.includes(token)) {
      score += 2;
      matched += 1;
    } else if (body.includes(token)) {
      score += 1;
      matched += 1;
    } else if (secondary.includes(token)) {
      score += 0.5;
      matched += 1;
    }
  }
  let runHit = false;
  let runSpan = 0;
  let runSpanHub = true;
  let runSpanInTitle = false;
  const isHub = typeof plan.hub === 'function' ? plan.hub : () => false;
  for (const run of runs) {
    // Longest contiguous stretch of the run whose bigrams are all present. All-or-nothing
    // was the old rule, and it made a sentence with one unseen word return nothing:
    // "回滚窗口" found the entry, "回滚窗口多久？" did not, because 多久 appears in no
    // document. Requiring a *contiguous* stretch still rejects the case the old rule was
    // written for — a note that happens to contain 路径 and 断言 in unrelated clauses has
    // a longest span of 2 characters, not 4.
    let span = 0;
    let current = 0;
    let spanHub = true;
    let currentHub = true;
    let spanEnd = 0;
    for (let i = 0; i + 1 < run.length; i += 1) {
      const bigram = run.slice(i, i + 2);
      // The alias/tag text counts for admission as well as scoring. Without it a Chinese query whose only match is an
      // inherited title fails the contiguous-span test and the row is dropped after the index already found it.
      if (title.includes(bigram) || body.includes(bigram) || secondary.includes(bigram)) {
        if (!isHub(bigram)) currentHub = false;
        current += 1;
        if (current > span) {
          span = current;
          spanHub = currentHub;
          spanEnd = i + 2;
        }
      } else {
        current = 0;
        currentHub = true;
      }
    }
    // `span` counts bigrams; a stretch of n bigrams covers n+1 characters.
    const spanChars = span === 0 ? 0 : span + 1;
    const spanText = span === 0 ? '' : run.slice(spanEnd - spanChars, spanEnd);
    // A two-character span only counts as evidence when it is a real content word *and*
    // it appears in the title. Without the title requirement, "完全无关的问题？" was
    // admitted by an entry whose body happened to contain 问题 — the query had no topic
    // overlap at all. The title is the entry's subject, so that is where weak evidence
    // has to be.
    const inTitle = spanText.length > 0 && title.includes(spanText);
    if (spanChars > runSpan) {
      runSpan = spanChars;
      runSpanHub = spanHub;
      runSpanInTitle = inTitle;
    } else if (spanChars === runSpan) {
      if (spanHub === false) runSpanHub = false;
      if (inTitle) runSpanInTitle = true;
    }
    if (spanChars === run.length) {
      runHit = true;
      score += 3;
    }
  }
  const coverage = tokens.length === 0 ? 0 : matched / tokens.length;
  return {
    score: tokens.length === 0 ? 0 : score / (tokens.length + 1),
    runHit,
    runSpan,
    runSpanHub,
    runSpanInTitle,
    coverage,
    latinTokens: latinTokens.length,
    latinMatched,
    latinCoverage: latinTokens.length === 0 ? 0 : latinMatched / latinTokens.length,
    latinStrongTokens,
    latinStrongMatched,
    hasRuns: runs.length > 0,
  };
}

/**
 * Run one search.
 *
 * An empty query is not an error: it means "list what you have", which is the
 * question users actually ask. That path pages through the newest entries with
 * the same `total`/`cursor` contract, so a caller does not need a second tool.
 *
 * @param store - open store.
 * @param request - `query`, `scopeKeys`, `statuses`, `kinds`, `tags`, `asOf`,
 *   `limit`, `cursor`, `detail`, `sessionId`, `scopeKey`, `channel`. An explicit `scopeKeys: []`
 *   closes the search; omitting `scopeKeys` keeps the whole-tree default for within/excluding callers.
 *   A supplied non-empty `within` with no usable node id also closes the search, as do a supplied `scopeKeys`
 *   array with no usable key, a non-empty `classes` / `kinds` list with no usable entry, and a supplied
 *   `statuses` / `tags` value that is not an array or is a non-empty array with no usable entry. 8.6.194: a
 *   non-array `within` / `classes` / `kinds` value is treated the same way as `statuses` / `tags` and closes.
 * @returns `{total, matchedTotal, partial, returned, hasMore, cursor, channels, tookMs, hits}`.
 */
export async function search(store, request) {
  const started = Date.now();
  // A caller that partitions by provenance tree has no legacy scope to name, and forcing it to pass an empty array
  // would be an argument about history rather than about the search. Normalised here so every downstream reader — the
  // hash, the filter, the recent list — sees the same shape. 8.6.190: remember whether the array was *supplied*:
  // an explicitly empty read set is closed, while an omitted one stays the whole-tree default.
  const usableScopeKeys = Array.isArray(request.scopeKeys)
    ? request.scopeKeys.filter((key) => typeof key === 'string' && key !== '')
    : [];
  // 8.6.192: a supplied scopeKeys array with no usable key is closed just like [] (8.6.190), and unusable entries
  // never reach SQLite as unbound parameter types.
  const scopeKeysClosed = Array.isArray(request.scopeKeys) && usableScopeKeys.length === 0;
  // 8.6.191 / 8.6.194: a supplied non-empty `within` whose entries are all unusable — or a supplied non-array
  // `within` — must not widen to the whole tree.
  const withinSupplied = request.within !== undefined && request.within !== null;
  const withinClosed =
    withinSupplied &&
    (!Array.isArray(request.within) ||
      (request.within.length > 0 && request.within.every((id) => typeof id !== 'string' || id === '')));
  // 8.6.192 / 8.6.194: a non-empty classes/kinds list whose entries are all unusable — or a supplied non-array
  // `classes` / `kinds` — names no class; it must not widen to all. Omitted / null stays no class filter.
  const classFilterClosed = ['kinds', 'classes'].some((key) => {
    const value = request[key];
    if (value === undefined || value === null) return false;
    if (!Array.isArray(value)) return true;
    return value.length > 0 && !value.some((c) => typeof c === 'string' && c !== '');
  });
  // 8.6.193: statuses and tags are filter arrays too. Normalize supplied values to usable non-empty strings so a
  // non-array value or a non-string entry never reaches SQLite as an unbound parameter type and a supplied filter that
  // names nothing cannot silently widen. Omitted/null `statuses` keeps the ['active'] default; an empty `statuses` list
  // already matched nothing (now closed explicitly); an empty `tags: []` stays the documented "no tag filter".
  const statusesSupplied = request.statuses !== undefined && request.statuses !== null;
  const usableStatuses = Array.isArray(request.statuses)
    ? request.statuses.filter((s) => typeof s === 'string' && s !== '')
    : [];
  const statusesClosed =
    statusesSupplied && (!Array.isArray(request.statuses) || usableStatuses.length === 0);
  const statuses = statusesSupplied ? usableStatuses : ['active'];
  const tagsSupplied = request.tags !== undefined && request.tags !== null;
  const usableTags = Array.isArray(request.tags)
    ? request.tags.filter((t) => typeof t === 'string' && t !== '')
    : [];
  const tagsClosed =
    tagsSupplied && (!Array.isArray(request.tags) || (request.tags.length > 0 && usableTags.length === 0));
  const scoped = {
    ...request,
    scopeKeys: usableScopeKeys,
    scopeKeysClosed,
    statuses,
    statusesClosed,
    tags: usableTags,
    tagsClosed,
    within: Array.isArray(request.within) ? request.within : [],
    classes: Array.isArray(request.classes) ? request.classes : [],
    kinds: Array.isArray(request.kinds) ? request.kinds : [],
    withinClosed,
    classFilterClosed,
    excluding: Array.isArray(request.excluding) ? request.excluding : [],
    includeArchived: request.includeArchived === true,
  };
  // 8.6.115: a non-finite page size used to reach SQLite as NaN — LIMIT NaN matched no rows, so search() returned
  // total=60 returned=0 limit=NaN hasMore=true, an empty page claiming more hits. A fractional size was passed through
  // as-is. Normalise here so every caller (MCP, CLI, slash, host tools, library users) gets a finite whole number in
  // 1..50: NaN / non-numeric -> 10 (the default); finite values are floored then clamped; Infinity still means 50 and
  // negative values still clamp to 1.
  // 8.6.134: a page size is a number or a non-blank numeric string — nothing else. `Number(scoped.limit ?? 10)` used
  // to turn `true` / `false` into 1, `[]` and `''` / `'   '` into 0 (clamped to 1), `[5]` into 5 and an object with
  // valueOf into its value, so a caller who never asked for a one-hit page got limit 1 with hasMore=true. Booleans,
  // arrays, objects, blank strings, NaN and non-numeric strings now fall back to the default 10; the documented
  // numeric cases are unchanged (0 / negatives clamp to 1, fractions floor, Infinity / >50 → 50, '3' → 3).
  // 8.6.136: shared numericInput() — a number as is, a non-blank numeric string read with Number(), anything else NaN.
  const rawLimit = numericInput(scoped.limit);
  const limit = Number.isNaN(rawLimit) ? 10 : Math.max(1, Math.min(Math.floor(rawLimit), 50));
  const detail = DETAIL_CHARS[scoped.detail] === undefined ? 'snippet' : scoped.detail;
  const query = String(scoped.query ?? '').trim();
  if (query.length === 0) return listRecent(store, scoped, { limit, detail, started });

  // 8.6.110: the cursor is validated BEFORE the "nothing searchable in this query" shortcut. That shortcut (queries with
  // no searchable token, e.g. a single letter or punctuation) used to return an empty page even when the caller had
  // passed an undecodable token or a cursor that belonged to another result set — so a rejected cursor looked exactly
  // like "no hits". The CLI refuses rejected cursors (exit 2, never an empty page); validating here keeps that true for
  // every caller whatever the query text. A syntactically valid cursor next to a query whose plan is empty can never be
  // continued (no result set exists for that query), so it is reported as a mismatch. The no-cursor empty-plan answer is
  // unchanged: the same zero page, no error.
  const emptyPage = { total: 0, matchedTotal: 0, partial: false, returned: 0, limit, hasMore: false, cursor: null, channels: [], tookMs: 0, hits: [] };
  const cursor = decodeCursor(scoped.cursor);
  if (scoped.cursor !== undefined && cursor === undefined) return { ...emptyPage, error: 'cursor-invalid' };
  // 8.6.190 / 8.6.191 / 8.6.192 / 8.6.193 / 8.6.194: a supplied read set with no usable key, a supplied non-empty
  // `within` with no usable node id (or a non-array `within`), a non-empty `classes`/`kinds` list with no usable
  // entry (or a non-array `classes`/`kinds`), or a supplied `statuses`/`tags` value with no usable entry has no result
  // set at all. Checked before the query-plan shortcut so a valid cursor still reports cursor-mismatch and no
  // candidate query runs.
  if (scopeKeysClosed || withinClosed || classFilterClosed || statusesClosed || tagsClosed) {
    if (cursor !== undefined) return { ...emptyPage, error: 'cursor-mismatch' };
    return { ...emptyPage };
  }
  const plan = buildQueryPlan(query, { hub: store.hubPredicate?.() });
  if (plan.match.length === 0 && plan.fallbackChars.length === 0) {
    if (cursor !== undefined) return { ...emptyPage, error: 'cursor-mismatch' };
    return { ...emptyPage };
  }
  const base = {
    query,
    scopeKeys: scoped.scopeKeys,
    scopeKeysClosed,
    withinClosed,
    classFilterClosed,
    statusesClosed,
    tagsClosed,
    // The provenance bounds. `within` unions subtrees, `excluding` subtracts from the result; both are node ids (a
    // node id also selects everything beneath it). Empty means the whole tree.
    within: Array.isArray(request.within) ? request.within : [],
    excluding: Array.isArray(request.excluding) ? request.excluding : [],
    includeArchived: request.includeArchived === true,
    includeQuarantined: request.includeQuarantined === true,
    statuses: scoped.statuses,
    kinds: scoped.kinds,
    classes: Array.isArray(scoped.classes) ? scoped.classes : [],
    // 8.6.235 (round 290): default to the Store clock rather than the wall clock, so a Store with a `now` hook
    // (tests, embedders) has search / list / stats / indexEntries agree on which entries are current.
    now: scoped.now ?? (typeof store.now === 'function' ? store.now() : Date.now()),
    asOf: Number.isFinite(scoped.asOf) ? scoped.asOf : undefined,
    plan,
    // Defaulted here rather than required from every caller.
    //
    // It used to be `scoped.channel`, and no caller passed one — so the vector channel was configured,
    // health-reported, and never once consulted. A capability that every call site forgets to enable is
    // not a capability; the store already owns the channel, so the search uses it unless told otherwise.
    channel: scoped.channel ?? store.embedding,
  };
  const hash = queryHash({ ...base, tags: scoped.tags });
  // (cursor validity was decided above, before the empty-plan shortcut; only the binding to this query's hash is left)
  if (cursor !== undefined && cursor.hash !== hash) return { ...emptyPage, error: 'cursor-mismatch' };
  const offset = cursor?.offset ?? 0;

  // Candidate generation. Three bounded sources; any one of them may be empty.
  // The recency sweep only runs when the full-text channel found little: when
  // it already produced a full window there is nothing left for recency to
  // rescue, and the sweep would sort the whole scope for nothing.
  const timings = {};
  let mark = Date.now();
  const fullText = fullTextCandidates(store, base, FTS_WINDOW);
  timings.fts = Date.now() - mark; mark = Date.now();
  timings.recent = 0;
  const entity = entityCandidates(store, base);
  timings.entity = Date.now() - mark; mark = Date.now();
  const byId = new Map();
  const add = (row) => {
    if (row === undefined || byId.has(row.id)) return;
    byId.set(row.id, row);
  };
  for (const row of fullText.rows) add(row);
  for (const row of entity.rows) add(row);

  const channels = [];
  if (fullText.rows.length > 0) channels.push('lexical');
  if (entity.rows.length > 0) channels.push('entity');

  // With lexical candidates this re-ranks them. With none it searches the whole scope, which is the
  // only arrangement where the channel can answer a question that shares no words with the entry.
  const vector = await vectorCandidates(store, base, [...byId.values()]);
  timings.vector = Date.now() - mark; mark = Date.now();
  if (vector.scores.size > 0) channels.push('vector');
  if (vector.recalled === true) {
    // The vector-only query already selected full ROW_COLUMNS under the shared filters; reuse those exact rows (the
    // old re-select by id was partial and could pick an arbitrary revision per id). Z.40 review fix.
    for (const row of vector.rows ?? []) add(row);
  }

  const now = base.now;
  // One clock read for the whole ranking pass: reading the memory unit inside the loop would let two
  // candidates be scored against different instants.
  const muNow = store.muNow();
  // Candidate rows come from three different queries that each select their own columns, so the MU
  // stamp is fetched once here instead of being threaded through all three.
  const muTouches = new Map();
  const candidateIds = [...byId.keys()];
  if (candidateIds.length > 0) {
    const usage = store.db
      .prepare(
        `SELECT id, p_base, mu_base FROM memory_usage
          WHERE id IN (${candidateIds.map(() => '?').join(', ')})`,
      )
      .all(...candidateIds);
    for (const row of usage) muTouches.set(row.id, positionOf({ pBase: row.p_base, muBase: row.mu_base }, muNow));
  }
  const ranked = [];
  for (const row of byId.values()) {
    const lexical = lexicalDetail(row, plan);
    const entityHits = entity.hits.get(row.id) ?? 0;
    const vectorScore = vector.scores.get(row.id) ?? 0;
    // Admission: a CJK run must be fully evidenced; word-only queries need at
    // least half their tokens. Recency is a tie-breaker, never an admission
    // ticket, so a row no other signal matched does not appear just by being new.
    // Admission. When the query contains a CJK run, a contiguous stretch of at least three
  // characters in the *same* run has to appear in the entry. Three was chosen against the
  // two failure modes:
  //   - all-or-nothing (the old rule) rejected "回滚窗口多久？" for a 6-character entry
  //     match, because 多久 is in no document — so any sentence with one unfamiliar word
  //     returned nothing at all;
  //   - plain token coverage admitted notes that merely contain two of the words in
  //     different clauses, which is the false positive the run rule existed to stop.
  // A contiguous span is the middle ground: scattered words do not form one, and a real
  // entry match always does.
  // A 2-character span is admitted only when it is a real content word rather than a term
  // that appears in a sixth of the store — `hub` is the existing frequency predicate, so
  // "回滚" passes and "我们" does not. Below 20 entries every token is a non-hub, which is
  // the right answer for a small store: missing a recall is worse than one extra candidate.
  const cjkAdmitted = lexical.hasRuns
    ? lexical.runHit || lexical.runSpan >= 3 || (lexical.runSpan === 2 && lexical.runSpanHub === false && lexical.runSpanInTitle)
    : lexical.coverage >= 0.5;
  // Bilingual queries may also be admitted by word evidence alone: at least one matched word that is neither a hub
  // word of this store ("dsh" appears in >15% of entries) nor an English function word ("the", "how", "please"),
  // and at least half of such content words in the query. A stray common English word in a Chinese question must
  // not turn it into a match. Pure-CJK queries have no word tokens, so their span rule is unchanged; word-only
  // queries keep their existing half-coverage rule and gain the stronger-evidence route below.
  const latinAdmitted = lexical.latinStrongMatched >= 1 && lexical.latinStrongMatched / Math.max(1, lexical.latinStrongTokens) >= 0.5;
  // A long English question ("When renumbering seq in a DSH v4 session log, which nested references…") carries
  // many words that no short memory repeats; half of all tokens is unreachable even when several distinctive content
  // words match. Word-only queries (no CJK run) are therefore also admitted on strong content evidence: at least
  // three distinct matched content words (non-hub, non-function). Ranking still decides the order afterwards.
  const wordOnlyStrongAdmitted = lexical.hasRuns === false && lexical.latinStrongMatched >= 3;
  const lexicalAdmitted = cjkAdmitted || latinAdmitted || wordOnlyStrongAdmitted;
  if (!lexicalAdmitted && entityHits === 0 && vectorScore === 0) continue;
    // Distance from the habitat on the signed axis, never calendar age.
    //
    // This used to be `exp(-age / (30 * DAY))`, which made a note written yesterday and never used
    // outrank a rule in daily use written last year. "Recent" means "close to the working set", and the
    // working set is the habitat at zero — an entry at the entrance is new but not yet settled, an entry far
    // left is being forgotten, and both are further from usefulness than one sitting at zero.
    const position = muTouches.get(row.id);
    const distance = position === undefined || position === null ? Number.POSITIVE_INFINITY : Math.abs(position);
    const recency = Number.isFinite(distance) ? Math.exp(-distance / MU_RECENCY_SCALE) : 0;
    const score = lexical.score + 0.5 * Math.min(entityHits, 3) + vectorScore + 0.05 * recency;
    const hits = [];
    if (lexicalAdmitted) hits.push('lexical');
    if (entityHits > 0) hits.push('entity');
    if (vectorScore > 0) hits.push('vector');
    ranked.push({ row, score, channels: hits });
  }
  ranked.sort((a, b) => b.score - a.score || (a.row.id < b.row.id ? -1 : 1));
  timings.rank = Date.now() - mark; mark = Date.now();
  const windowed = ranked.slice(0, RANK_WINDOW);

  let page = windowed;
  if (Array.isArray(request.tags) && request.tags.length > 0) {
    const allowed = tagAllowedIds(store, base, scoped.tags);
    page = windowed.filter((entry) => allowed.has(entry.row.id));
  }

  const total = page.length;
  const slice = page.slice(offset, offset + limit);
  const nextOffset = offset + slice.length;
  const hasMore = nextOffset < total;
  const hits = slice.map((entry) => hydrateOne(entry, detail));
  // One lookup for the whole page, not one per hit: a path of ids is precise but unreadable, and the labels are the
  // part that lets a reader decide anything from it.
  attachPathLabels(store, hits);
  const tookMs = Date.now() - started;
  const withheld = withheldCount(store, filterSql(base));
  const result = {
    total,
    matchedTotal: fullText.matchedTotal,
    partial: fullText.matchedTotal === null || total < fullText.matchedTotal,
    returned: hits.length,
    // How many withheld entries sit under this search's structured filters (not a query-match count; see the note at
    // the quarantine gate in filterSql). Present even at zero so a caller can tell an empty scope from a gated one.
    withheld,
    limit,
    hasMore,
    cursor: hasMore ? encodeCursor({ offset: nextOffset, hash }) : null,
    channels: [...new Set(channels)],
    tookMs,
    timings,
    hits,
  };
  // Internal callers (loci_recall) fetch a wider page than they show and record use for the entries they actually return;
  // `deferUsage` lets them do that once, with the real shown ids. An as-of read is not evidence that the present head is
  // in use, so direct as-of searches keep the audit line but do not bump usage for present rows.
  if (scoped.deferUsage !== true) {
    store.recordRecall?.({
      sessionId: scoped.sessionId,
      scopeKey: scoped.scopeKey,
      query,
      total,
      returned: hits.length,
      tookMs,
      channels: result.channels,
      hits: base.asOf === undefined ? hits.map((hit) => hit.id) : [],
    });
  }
  return result;
}

/**
 * Turn one ranked candidate into the caller-facing hit.
 * @param entry - `{row, score, channels}`.
 * @param detail - snippet/overview/full.
 * @returns the hit.
 */
/**
 * Attach the human-readable labels for each hit's provenance path.
 *
 * A path of ids (`session:28851ce6-...`) is precise but tells a reader nothing they can act on. With labels it reads
 * as "会话「排查代理端口」→ 工作区「hermes」→ 设备「invictus」", which is the form that makes a relevance judgement
 * possible without opening the memory.
 *
 * Best effort: a missing node table (an old database mid-migration) must not fail a search.
 *
 * @param store - the store, for its database handle.
 * @param hits - hydrated hits, mutated in place.
 */
export function attachPathLabels(store, hits) {
  const ids = new Set();
  for (const hit of hits) {
    for (const id of String(hit.path ?? '').split('/')) if (id !== '') ids.add(id);
  }
  if (ids.size === 0) return;
  let labels;
  try {
    const marks = [...ids].map(() => '?').join(', ');
    labels = new Map(
      store.db
        .prepare(`SELECT id, kind, label FROM node WHERE id IN (${marks})`)
        .all(...ids)
        .map((row) => [row.id, row]),
    );
  } catch {
    return;
  }
  for (const hit of hits) {
    hit.pathLabels = String(hit.path ?? '')
      .split('/')
      .filter((id) => id !== '')
      .map((id) => {
        const row = labels.get(id);
        return { id, kind: row?.kind ?? id.split(':')[0], label: row?.label ?? '' };
      });
  }
}

function hydrateOne(entry, detail) {
  const row = entry.row;
  const body = String(row.body ?? '');
  const maxChars = DETAIL_CHARS[detail] ?? DETAIL_CHARS.snippet;
  const text = maxChars >= body.length ? body : makeSnippet(body, [], maxChars);
  return {
    id: row.id,
    revision: Number(row.revision),
    scope: row.scope,
    scopeKey: row.scope_key,
    scopeLabel: row.scope_label,
    // The provenance path travels with the result. It is not decoration: it is how a reader decides whether this
    // memory applies without opening it, which is what makes "recall is the boundary" work at all.
    path: row.path ?? null,
    // Filled by `attachPathLabels` once the page is assembled — one query per page, not per hit.
    pathLabels: [],
    title: row.title,
    // The panel groups hits by class and labels each with it. Without it every result fell into "Other", and the row tried to print a
    // `kind` the payload never had ("kind.undefined").
    class: row.class ?? null,
    status: row.status,
    snippet: text,
    truncated: maxChars < body.length,
    tags: JSON.parse(row.tags ?? '[]'),
    validFrom: Number(row.valid_from),
    validTo: row.valid_to === null ? null : Number(row.valid_to),
    recordedAt: Number(row.recorded_at),
    updatedAt: Number(row.updated_at),
    pinned: Number(row.pinned) === 1,
    // 8.6.91: the stored flags of the hit (usually `[]`; `secret-redacted` or `imported` on some entries). Additive —
    // every search surface can now explain a redacted snippet instead of showing it as if it were ordinary text.
    flags: JSON.parse(row.flags ?? '[]'),
    score: Number(entry.score.toFixed(6)),
    channels: entry.channels,
  };
}

/**
 * Ids whose tag array contains every requested tag.
 * @returns the allowed id set.
 */
function tagAllowedIds(store, base, tags) {
  const filter = filterSql(base);
  const clauses = tags.map(() => 'EXISTS (SELECT 1 FROM json_each(m.tags) WHERE value = ?)').join(' AND ');
  const rows = store.db
    .prepare(`SELECT m.id FROM memory m WHERE ${filter.sql} AND ${clauses}`)
    .all(...filter.params, ...tags);
  return new Set(rows.map((row) => row.id));
}

/**
 * Page the newest entries, for a search with no query.
 *
 * This is what "what do you remember?" actually needs: no fabricated query
 * string, the same `total`/`cursor` contract as a real search, and the same
 * detail levels. Order is by insertion (`ord`), which is also the id order, so
 * a cursor is stable even while rows are being written.
 *
 * @param store - open store.
 * @param request - the search request.
 * @param options - `limit`, `detail`, `started`.
 * @returns a search-shaped page.
 */
/**
 * How many entries the quarantine gate removed from this exact filter.
 *
 * Returns 0 when the caller asked to include them — the number would be meaningless then, and reporting it as "withheld"
 * would be a lie.
 *
 * @param store - open store.
 * @param filter - the result of `filterSql`.
 * @returns the count.
 */
function withheldCount(store, filter) {
  if (filter.withheldSql === undefined) return 0;
  try {
    return Number(store.db.prepare(`SELECT COUNT(*) AS n FROM memory m WHERE ${filter.withheldSql.sql}`).get(...filter.withheldSql.params)?.n ?? 0);
  } catch {
    return 0;
  }
}

function listRecent(store, request, options) {
  const { limit, detail, started } = options;
  const filter = filterSql({
    scopeKeys: request.scopeKeys,
    scopeKeysClosed: request.scopeKeysClosed === true,
    withinClosed: request.withinClosed === true,
    classFilterClosed: request.classFilterClosed === true,
    statusesClosed: request.statusesClosed === true,
    statuses: request.statuses ?? ['active'],
    kinds: request.kinds,
    classes: request.classes,
    within: request.within,
    excluding: request.excluding,
    includeArchived: request.includeArchived === true,
    includeQuarantined: request.includeQuarantined === true,
    now: request.now ?? (typeof store.now === 'function' ? store.now() : Date.now()),
    asOf: Number.isFinite(request.asOf) ? request.asOf : undefined,
  });
  const tagClauses =
    request.tagsClosed === true
      ? ' AND 1 = 0'
      : Array.isArray(request.tags) && request.tags.length > 0
        ? ` AND ${request.tags.map(() => 'EXISTS (SELECT 1 FROM json_each(m.tags) WHERE value = ?)').join(' AND ')}`
        : '';
  const tagParams = request.tagsClosed === true ? [] : Array.isArray(request.tags) ? request.tags : [];
  const total = Number(
    store.db
      .prepare(`SELECT COUNT(*) AS n FROM memory m WHERE ${filter.sql}${tagClauses}`)
      .get(...filter.params, ...tagParams)?.n ?? 0,
  );
  const cursor = request.cursor === undefined ? undefined : decodeCursor(request.cursor);
  if (request.cursor !== undefined && cursor === undefined) {
    return { total: 0, matchedTotal: 0, partial: false, returned: 0, limit, hasMore: false, cursor: null, channels: [], tookMs: 0, hits: [], error: 'cursor-invalid' };
  }
  // A listing only continues a listing with the same filters: decodeCursor alone accepted a cursor from any other
  // search/flag combination and applied its offset to a different row set. Z.40 review fix.
  const listingHash = hashForListing({ ...request, kinds: request.kinds });
  if (cursor !== undefined && cursor.hash !== listingHash) {
    return { total: 0, matchedTotal: 0, partial: false, returned: 0, limit, hasMore: false, cursor: null, channels: [], tookMs: Date.now() - started, hits: [], error: 'cursor-mismatch' };
  }
  const offset = cursor?.offset ?? 0;
  const rows = store.db
    .prepare(
      `SELECT ${ROW_COLUMNS} FROM memory m WHERE ${filter.sql}${tagClauses}
       ORDER BY m.ord DESC LIMIT ? OFFSET ?`,
    )
    .all(...filter.params, ...tagParams, limit, offset);
  const hits = rows.map((row) => hydrateOne({ row, score: 0, channels: ['recent'] }, detail));
  const hasMore = offset + hits.length < total;
  const result = {
    total,
    matchedTotal: total,
    partial: false,
    returned: hits.length,
    withheld: withheldCount(store, filter),
    limit,
    hasMore,
    cursor: hasMore ? encodeCursor({ offset: offset + hits.length, hash: listingHash }) : null,
    channels: ['recent'],
    tookMs: Date.now() - started,
    hits,
  };
  if (request.deferUsage !== true) {
    store.recordRecall?.({
      sessionId: request.sessionId,
      scopeKey: request.scopeKey,
      query: '',
      total,
      returned: hits.length,
      tookMs: result.tookMs,
      channels: ['recent'],
      hits: Number.isFinite(request.asOf) ? [] : hits.map((hit) => hit.id),
    });
  }
  return result;
}

/**
 * Cursor hash for a listing (same query-shape guard as a search).
 * @param request - the listing request.
 * @returns a short digest.
 */
function hashForListing(request) {
  return queryHash({
    query: '',
    scopeKeys: request.scopeKeys,
    scopeKeysClosed: request.scopeKeysClosed === true,
    withinClosed: request.withinClosed === true,
    classFilterClosed: request.classFilterClosed === true,
    statusesClosed: request.statusesClosed === true,
    tagsClosed: request.tagsClosed === true,
    statuses: request.statuses ?? ['active'],
    kinds: request.kinds,
    classes: request.classes,
    within: request.within,
    excluding: request.excluding,
    tags: request.tags,
    asOf: Number.isFinite(request.asOf) ? request.asOf : undefined,
    includeArchived: request.includeArchived === true,
    includeQuarantined: request.includeQuarantined === true,
  });
}

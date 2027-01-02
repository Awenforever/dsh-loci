/**
 * The activity feed behind the sidebar mirror: what changed recently, in the
 * order it changed.
 *
 * The audit log already records every write, revision, trust change and
 * deletion with ids and byte counts — but it deliberately carries no titles, so
 * it cannot be turned into a human-readable feed on its own. This module joins
 * the audit tail to the current rows and produces two views over the same
 * events:
 *
 * - `feed`    — newest first, one line per event, with the title it touched;
 * - `digest`  — the counts the compact sidebar card shows ("3 added · 1 revised").
 *
 * The join is bounded (audit tail → ids → rows), so a large store never loads
 * into memory to render a card.
 * @module dsh-loci/store/activity
 */

import { wholeOption } from './options.js';
import { numericInput } from '../numeric.js';

/** Events that belong in the "what changed" surface. */
const FEED_EVENTS = new Set(['write', 'verify', 'delete', 'import', 'maintenance']);

/** Titles are clipped here, not in the UI, so every surface agrees. */
const TITLE_CLIP = 96;

/** One clause of a note: long enough to say something, short enough for a narrow card. */
const GIST_CHARS = 52;

import { positionOf } from './axis.js';
import { budgetFor } from '../budget.js';
import { muNow } from './mu.js';

/**
 * The change a `write` audit line represents.
 * @param event - parsed audit line.
 * @returns `'added' | 'revised'`.
 */
function writeKind(event) {
  return Number(event.rev) > 1 ? 'revised' : 'added';
}

/**
 * "What it knows", for the sidebar card.
 *
 * This is deliberately not a change log and not a set of counters. The card is a
 * page of notes: three or four statements that are currently true, each labelled
 * with what kind of understanding it is (a consensus, a lesson, a fact), plus the
 * freshness — which is what tells a reader "yes, it understood that just now".
 *
 * Order is by **when it was last used**, not by when it was written. Writing a memory puts it at the entrance of the axis, so
 * ordering by `verified_at`/`updated_at` guaranteed that the card showed a memory at the far right end of its own picture —
 * the strip could never move. Use is what makes a memory interesting, and it is already recorded: `memory_usage.mu_base` is
 * rewritten both when an entry is injected into the prompt and when its full text is read (`store.js` calls
 * `anchorAfterRecall` on both), so a larger `mu_base` means "more recently active".
 *
 * It is deliberately the μ clock and not a wall clock: §III of the architecture says ordering is judged by μ, and the calendar
 * must never decide what is fresh.
 *
 * @param store - open store.
 * @param options - `limit`, `scopeKeys`.
 * @returns `{items, pending, generatedAt}`.
 */
export function buildKnowledge(store, options = {}) {
  const limit = wholeOption(options.limit, 4, 1, 20);
  const scopeKeys = Array.isArray(options.scopeKeys) ? options.scopeKeys : store.allScopeKeys();
  const empty = { items: [], pending: 0, generatedAt: Date.now() };
  if (scopeKeys.length === 0) return empty;

  // Round 287 (8.6.232): "current" includes the event-time interval — an entry with a future valid_to is still valid
  // now, exactly as stats.liveClause / countAttention / indexEntries treat it. Without this the card omitted a live
  // clean note and its pending count disagreed with the badge and the prompt notice.
  const storeNow = typeof store.now === 'function' ? Number(store.now()) : Date.now();
  const now = Number.isFinite(storeNow) ? storeNow : Date.now();
  const marks = scopeKeys.map(() => '?').join(', ');
  // 8.6.196 (round 249): the card answers "what is currently understood", so an entry a person archived or the
  // quarantine gate withheld is not a note. Archiving keeps status='active' and valid_to=NULL; without the archive /
  // quarantine predicates those rows still appeared as the card's latest note. Spelled out explicitly (deleted_at as
  // well as status) so the live predicate is self-contained and matches indexEntries / ruleEntries / search.
  const rows = store.db
    .prepare(
      `SELECT m.id, m.class, m.title, m.body, m.scope_label, m.status, m.pinned,
              COALESCE(m.verified_at, m.updated_at) AS at
       FROM memory m
       LEFT JOIN memory_usage u ON u.id = m.id
       WHERE m.scope_key IN (${marks})
         AND m.status = 'active'
         AND (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ?
         AND m.archived_at IS NULL
         AND m.deleted_at IS NULL
         AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
         AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
       ORDER BY (u.mu_base IS NULL) ASC, u.mu_base DESC, m.pinned DESC, at DESC
       LIMIT ?`,
    )
    .all(...scopeKeys, now, now, limit);

  // What is held back from the model. It used to count parked candidates; parking is gone, so the honest number is the
  // one the badge uses too: entries withheld because the text reads like an instruction, or because it echoed the index.
  const pending = Number(
    store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM memory
         WHERE scope_key IN (${marks}) AND status = 'active' AND archived_at IS NULL AND (valid_to IS NULL OR valid_to > ?) AND valid_from <= ?
           AND (COALESCE(flags, '[]') LIKE '%"instruction-like"%' OR COALESCE(flags, '[]') LIKE '%"index-echo"%')`,
      )
      .get(...scopeKeys, now, now)?.n ?? 0,
  );

  return {
    items: rows.map((row) => ({
      id: row.id,
      class: row.class,
      title: clip(row.title),
      // The first sentence of the body, so the card can write a summary that says
      // something rather than repeating the headline.
      gist: gistOf(row.body, row.title),
      scope: row.scope_label,
      pinned: row.pinned === 1 || row.pinned === true,
      // Carried so the card can label what kind of memory this is. Without it the card shows a memory and
      // leaves the reader to guess whether it applies to everything or only to some topics — which is the one
      // thing that decides whether they will ever see it again.
      at: Number(row.at) || null,
    })),
    pending,
    generatedAt: Date.now(),
  };
}

/**
 * The one sentence from a body worth putting in a note.
 *
 * Bodies are written as "the fact, plus why it matters" — the first sentence is
 * the fact, and it is usually better prose than the title. It is skipped when it
 * merely restates the title, because "发布顺序。发布顺序是 staging…" reads worse
 * than the title alone.
 * @param body - stored body.
 * @param title - the entry title.
 * @returns a clipped first sentence, or null.
 */
function gistOf(body, title) {
  if (typeof body !== 'string') return null;
  const flat = body.replace(/\s+/g, ' ').trim();
  if (flat.length === 0) return null;
  const first = flat.split(/(?<=[。！？；.!?;])/)[0] ?? flat;
  const sentence = first.replace(/[。！？；.!?;]\s*$/, '').trim();
  if (sentence.length < 6) return null;
  const normalizedTitle = String(title ?? '').replace(/\s+/g, '').trim();
  if (normalizedTitle.length > 0 && sentence.replace(/\s+/g, '').startsWith(normalizedTitle)) return null;
  return sentence.length <= GIST_CHARS ? sentence : `${sentence.slice(0, GIST_CHARS - 1)}…`;
}

/**
 * Build the feed for one store.
 *
 * @param store - open store (`audit`, `db`).
 * @param options - `limit`, `since` (epoch ms), `auditWindow` (raw lines read).
 * @returns `{items, digest, generatedAt}`.
 */
export function buildActivity(store, options = {}) {
  const maintenance = [];
  const limit = wholeOption(options.limit, 40, 1, 200);
  const window = Math.max(limit, wholeOption(options.auditWindow, 400, 1, 2000));
  // 8.6.135: `since` is epoch ms — a finite number or a non-blank numeric string; anything else means "no lower bound"
  // (0). `Number.isFinite(options.since)` used to ignore numeric strings ('1700000000000' → 0 → the whole feed came
  // back unfiltered), booleans and arrays alike.
  // 8.6.136: shared numericInput(); a non-finite result still means "no lower bound" (0) for this surface.
  const sinceNumber = numericInput(options.since);
  const since = Number.isFinite(sinceNumber) ? sinceNumber : 0;
  const audit = store.auditTail(window);

  // Only the ids we are about to render are fetched, in one query.
  const wanted = [];
  for (const event of audit) {
    if (!FEED_EVENTS.has(event.event)) continue;
    if (typeof event.id === 'string') wanted.push(event.id);
  }
  const rows = new Map();
  if (wanted.length > 0) {
    const unique = [...new Set(wanted)].slice(-200);
    const marks = unique.map(() => '?').join(', ');
    for (const row of store.db
      .prepare(
        `SELECT m.id, m.class, m.title, m.scope, m.scope_label, m.status, m.mu_born,
                LENGTH(CAST(COALESCE(m.body, '') AS BLOB)) AS bytes,
                u.p_base AS pBase, u.mu_base AS muBase
         FROM memory m
         JOIN memory_head h ON h.ord = m.ord
         LEFT JOIN memory_usage u ON u.id = m.id
         WHERE m.id IN (${marks})`,
      )
      .all(...unique)) {
      // 8.6.270 (round 325): join memory_head so the lookup picks the CURRENT head revision, not an arbitrary one. The
      // query uses ix_memory_head (id, revision DESC), so an id with several revisions came back newest first and the
      // last row won `rows.set`: every feed event of a revised entry carried the FIRST revision's title, status
      // ('superseded' even while the entry was live), class and byte count. One row per id, the head, is the "current
      // row" this join's contract always described.
      // Position and age are both evaluated here, once, against the store's own clock — the same one the axis uses.
      const now = muNow(store.db);
      rows.set(row.id, {
        ...row,
        p: positionOf(row, now),
        age: row.mu_born === null || row.mu_born === undefined ? null : Math.max(0, now - Number(row.mu_born)),
        // The allowance at this row's position: the list shows "now big" beside "how big it may be", which is the pair that tells a
        // reader whether the entry is a problem.
        budget: budgetFor({ bytes: Number(row.bytes ?? 0), p: positionOf(row, now), class: row.class ?? 'episode' }, store.budgetParameters()),
      });
    }
  }

  const items = [];
  for (let index = audit.length - 1; index >= 0; index -= 1) {
    const event = audit[index];
    if (!FEED_EVENTS.has(event.event)) continue;
    // 8.6.135: a line with no usable timestamp is skipped here exactly as summarize() skips it — it used to pass
    // `NaN < since` (false) and appear in the feed with ts 0 even under a since bound, while the digest ignored it.
    const eventTs = Number(event.ts);
    if (!Number.isFinite(eventTs)) continue;
    if (eventTs < since) continue;
    // Maintenance is a footnote, not a headline. It is included only when the
    // caller asks for it, or when there is nothing else to show — a pass that
    // reindexed or expired rows should still be visible somewhere.
    if (event.event === 'maintenance' && options.includeMaintenance !== true) {
      maintenance.push(event);
      continue;
    }
    if (items.length >= limit) break;
    const row = typeof event.id === 'string' ? rows.get(event.id) : undefined;
    const title = typeof row?.title === 'string' ? row.title : undefined;
    items.push(normalize(event, row, title));
  }
  if (items.length === 0) {
    for (const event of maintenance.slice(0, limit)) items.push(normalize(event, undefined, undefined));
  }

  return { items, digest: summarize(audit, since), generatedAt: Date.now() };
}

/**
 * Turn one audit line into one feed item.
 * @param event - audit line.
 * @param row - current row for the id, when it still exists.
 * @param title - current title, when known.
 * @returns the feed item.
 */
function normalize(event, row, title) {
  const base = {
    ts: Number(event.ts) || 0,
    id: typeof event.id === 'string' ? event.id : null,
    title: clip(title),
    class: row?.class ?? null,
    scope: row?.scope_label ?? row?.scope ?? null,
    status: row?.status ?? event.status ?? null,
    bytes: Number.isFinite(row?.bytes) ? Number(row.bytes) : Number.isFinite(event.bytes) ? Number(event.bytes) : null,
    budget: row?.budget ?? null,
    // Where the entry sits on the μ axis, or null when the row predates the axis. Carried as a number so the panel renders it
    // rather than guessing: the feed is a list of events, but "which memory, and how old is it" is one question.
    p: Number.isFinite(row?.p) ? row.p : null,
    // How old the entry is, in μ. The feed shows this rather than the position: position is already drawn on the axis, age is not.
    age: Number.isFinite(row?.age) ? row.age : null,
  };
  switch (event.event) {
    case 'write':
      return {
        ...base,
        action: writeKind(event),
        revision: Number(event.rev) || null,
        redacted: Number(event.redactions) > 0,
        flagged: Array.isArray(event.flags) && event.flags.length > 0,
      };
    case 'verify':
      return {
        ...base,
        action: event.pinned === true ? 'pinned' : event.pinned === false ? 'unpinned' : 'active',
        to: event.status ?? null,
        actor: event.actor ?? null,
      };
    case 'delete':
      return {
        ...base,
        action: event.mode === 'purge' ? 'purged' : event.mode === 'restore' ? 'restored' : 'deleted',
        reason: typeof event.reason === 'string' ? clip(event.reason) : null,
      };
    case 'import':
      return {
        ...base,
        action: 'imported',
        count: Number(event.count) || 1,
        source: typeof event.source === 'string' ? clip(event.source) : null,
      };
    case 'maintenance':
      return {
        ...base,
        action: 'maintained',
        // The panel renders the tag as the action name, so the title has to say
        // something different: what the pass actually did.
        title:
          [
            Number(event.expiredWorking) > 0 ? `${Number(event.expiredWorking)} expired` : null,
            Number(event.closedCandidates) > 0 ? `${Number(event.closedCandidates)} closed` : null,
            event.reindexed === true ? 'index rebuilt' : null,
          ]
            .filter(Boolean)
            .join(' · ') || 'nothing to do',
        detail: {
          expiredWorking: Number(event.expiredWorking) || 0,
          closedCandidates: Number(event.closedCandidates) || 0,
          reindexed: event.reindexed === true,
        },
      };
    default:
      return { ...base, action: event.event };
  }
}

/**
 * Count the changes in a window, for the compact card.
 *
 * The counters are computed over the whole audit window, not over the page of
 * items that happens to be rendered: "3 today" must not depend on how many lines
 * the card asked for.
 *
 * The card shows a 24-hour and a 7-day number, which is what "did it learn
 * anything today" actually means to a user.
 * @param audit - the parsed audit tail.
 * @param since - epoch ms lower bound.
 * @returns `{today, week, total, lastAt}`.
 */
function summarize(audit, since) {
  const now = Date.now();
  const day = 86_400_000;
  let today = 0;
  let week = 0;
  let total = 0;
  let lastAt = null;
  for (const event of audit) {
    if (!FEED_EVENTS.has(event.event) || event.event === 'maintenance') continue;
    const ts = Number(event.ts);
    if (!Number.isFinite(ts) || ts < since) continue;
    total += 1;
    if (lastAt === null || ts > lastAt) lastAt = ts;
    const age = now - ts;
    if (age <= day) today += 1;
    if (age <= 7 * day) week += 1;
  }
  return { today, week, total, lastAt };
}

/**
 * Clip one line of text for a card.
 * @param value - candidate text.
 * @returns the clipped string, or null.
 */
function clip(value) {
  if (typeof value !== 'string' || value.trim().length === 0) return null;
  const flat = value.replace(/\s+/g, ' ').trim();
  return flat.length <= TITLE_CLIP ? flat : `${flat.slice(0, TITLE_CLIP - 1)}…`;
}

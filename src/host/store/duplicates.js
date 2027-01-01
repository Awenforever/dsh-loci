/**
 * Near-duplicate detection for `loci doctor`.
 *
 * This is a *read-only* diagnostic: it points at entries that look like the same
 * fact stated twice and leaves the decision to a person, because merging is a
 * judgement call (two similar sentences can be two genuinely different rules).
 *
 * Cost matters more than recall here — `doctor` runs on every support call, so the
 * scan is bounded:
 *   - only the head revision of live, injectable entries is considered;
 *   - candidate pairs come from a shared-tag or shared-title-token index, so the
 *     expensive comparison only runs on plausible pairs;
 *   - the scan stops at `maxEntries`.
 *
 * @module dsh-loci/store/duplicates
 */

import { wholeOption } from './options.js';
import { numericInput } from '../numeric.js';

/** How many entries one scan will look at. */
const MAX_ENTRIES = 2000;

/** How many groups the report will carry. */
const MAX_GROUPS = 20;

/** Pairs at or above this title/body overlap are reported. */
export const SIMILARITY_THRESHOLD = 0.62;

/**
 * Character-bigram Jaccard, ignoring case and whitespace.
 * @param a - first text.
 * @param b - second text.
 * @returns overlap in [0, 1].
 */
export function similarity(a, b) {
  const grams = (value) => {
    const text = String(value ?? '')
      .toLowerCase()
      .replace(/\s+/g, '');
    const set = new Set();
    // A one- or two-character title still needs one gram to compare.
    if (text.length < 2) {
      if (text.length === 1) set.add(text);
      return set;
    }
    for (let index = 0; index + 1 < text.length; index += 1) set.add(text.slice(index, index + 2));
    return set;
  };
  const left = grams(a);
  const right = grams(b);
  if (left.size === 0 || right.size === 0) return 0;
  let shared = 0;
  for (const gram of left) if (right.has(gram)) shared += 1;
  const jaccard = shared / (left.size + right.size - shared);
  // Containment answers a different question — "is one of these essentially the
  // other, with a word added?" — and it is the question that catches real
  // duplicates, because a restated sentence usually keeps most of the shorter
  // one. Taking the larger of the two keeps short CJK titles detectable without
  // lowering the bar for unrelated text.
  const containment = shared / Math.min(left.size, right.size);
  return Math.max(jaccard, containment);
}

/**
 * Find groups of near-duplicate entries.
 *
 * @param store - open store (needs `db`).
 * @param options - `limit` (groups), `maxEntries`, `threshold`.
 * @returns `{scanned, groups: [{ids, titles, similarity}]}`.
 */
export function findDuplicateGroups(store, options = {}) {
  // 8.6.124: non-integer options (NaN, fractions, booleans) used to reach SQLite as LIMIT ? and throw datatype
  // mismatch here; wholeOption gives them the default and clamps valid integers.
  const limit = wholeOption(options.limit, 5, 1, MAX_GROUPS);
  const maxEntries = wholeOption(options.maxEntries, MAX_ENTRIES, 1, MAX_ENTRIES);
  // 8.6.137: `threshold` is a similarity in [0, 1] — a finite number or a non-blank numeric string; anything else
  // uses SIMILARITY_THRESHOLD. `Number.isFinite(options.threshold)` used to ignore numeric strings, so
  // `threshold: '0.99'` silently reported near-duplicates at the default 0.62, and out-of-range numbers were used
  // as given (-1 accepted every bucketed pair, 2 reported none). Values are clamped to [0, 1] now.
  const rawThreshold = numericInput(options.threshold);
  const threshold = Number.isFinite(rawThreshold) ? Math.max(0, Math.min(1, rawThreshold)) : SIMILARITY_THRESHOLD;
  // Round 287 (8.6.232) + 8.6.243 (round 298): live means the event-time interval covers now
  // (valid_from <= now AND (valid_to IS NULL OR valid_to > now)); an entry with a future valid_to is live and belongs
  // in the duplicate scan, while one whose valid_from is still in the future does not, matching indexEntries / search.
  const storeNow = typeof store.now === 'function' ? Number(store.now()) : Date.now();
  const now = Number.isFinite(storeNow) ? storeNow : Date.now();

  // 8.6.197 (round 250): "live, injectable" means the same gate the index/rule/recall passes: archived rows stay
  // active + valid_to NULL, and quarantined rows stay active, so archived or withheld pairs used to appear as merge
  // candidates. Exclude both here (and deleted_at stays explicit alongside status).
  const rows = store.db
    .prepare(
      `SELECT id, title, body, tags
       FROM memory m
       WHERE m.revision = (SELECT MAX(revision) FROM memory x WHERE x.id = m.id)
         AND m.status = 'active'
         AND m.deleted_at IS NULL
         AND m.archived_at IS NULL
         AND (m.valid_to IS NULL OR m.valid_to > ?)
         AND m.valid_from <= ?
         AND COALESCE(m.flags, '[]') NOT LIKE '%"instruction-like"%'
         AND COALESCE(m.flags, '[]') NOT LIKE '%"index-echo"%'
       ORDER BY m.ord DESC
       LIMIT ?`,
    )
    .all(now, now, maxEntries);

  // Bucket by shared tag and by a title token, so only plausible pairs are compared.
  const buckets = new Map();
  const bucket = (key, index) => {
    const list = buckets.get(key);
    if (list === undefined) buckets.set(key, [index]);
    else list.push(index);
  };
  const parseTags = (value) => {
    try {
      const parsed = JSON.parse(value ?? '[]');
      return Array.isArray(parsed) ? parsed.map((tag) => String(tag).toLowerCase()) : [];
    } catch {
      return [];
    }
  };

  rows.forEach((row, index) => {
    for (const tag of parseTags(row.tags)) bucket(`tag:${tag}`, index);
    const title = String(row.title ?? '');
    // A 4-character window is long enough to be distinctive in both languages.
    // Step 1, not 2: two restatements rarely insert their extra word at the same
    // offset, and an aligned-only window set misses them completely.
    const flat = title.toLowerCase().replace(/\s+/g, '');
    for (let start = 0; start + 4 <= flat.length; start += 1) bucket(`win:${flat.slice(start, start + 4)}`, index);
  });

  const compared = new Set();
  const groups = [];
  for (const indexes of buckets.values()) {
    if (indexes.length < 2) continue;
    for (let i = 0; i < indexes.length; i += 1) {
      for (let j = i + 1; j < indexes.length; j += 1) {
        const left = indexes[i];
        const right = indexes[j];
        // A title that repeats the same 4-character window ("哈哈哈哈", "非常非常")
        // pushes one index into a bucket several times; without this guard the pair
        // (n, n) survives and `doctor` reports an entry as a near-duplicate of itself.
        if (left === right) continue;
        const key = left < right ? `${left}:${right}` : `${right}:${left}`;
        if (compared.has(key)) continue;
        compared.add(key);
        const a = rows[left];
        const b = rows[right];
        // Two rows of one entry (an older revision beside its head) are the same fact,
        // not a restatement of it; only distinct entries are worth a person's look.
        if (a.id === b.id) continue;
        // The title carries the claim; the body only breaks ties.
        const score = Math.max(similarity(a.title, b.title), 0.9 * similarity(`${a.title}\n${a.body}`, `${b.title}\n${b.body}`));
        if (score < threshold) continue;
        groups.push({
          ids: [a.id, b.id],
          titles: [a.title, b.title],
          similarity: Number(score.toFixed(3)),
        });
      }
    }
  }

  groups.sort((a, b) => b.similarity - a.similarity);
  return { scanned: rows.length, groups: groups.slice(0, limit) };
}

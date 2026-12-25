/**
 * Whole-number options for the store's bounded reads (limits, offsets, windows).
 *
 * 8.6.124: the builders and store methods used `Math.max(min, Math.min(max, value ?? fallback))`.
 * That keeps valid numbers in range but does not repair `NaN`, fractions, or booleans: on the
 * 8.6.123 source `buildKnowledge(store, { limit: NaN | 2.5 | 'abc' })`, `store.list`, `indexEntries`
 * and `usageReport` threw SQLite `datatype mismatch` (NaN / fraction reached `LIMIT ?` / `OFFSET ?`),
 * `buildActivity` returned 0 items for `limit: NaN`, `auditTail(NaN)` returned 0 events while
 * `auditTail(0)` returned the whole ring and `auditTail(-1)` dropped the oldest event, and
 * `limit: true` acted as 1. One rule here: a number that is an integer is clamped to [min, max];
 * anything else (missing, null, NaN, ±Infinity, fractions, strings, booleans, objects) uses the
 * caller's fallback. Callers are expected to pass a valid fallback inside the range.
 *
 * @param value - the option as received.
 * @param fallback - the default when the option is absent or not an integer.
 * @param min - smallest allowed integer.
 * @param max - largest allowed integer.
 * @returns an integer in [min, max].
 */
export function wholeOption(value, fallback, min, max) {
  const n = typeof value === 'number' && Number.isInteger(value) ? value : fallback;
  return Math.max(min, Math.min(max, n));
}

/**
 * One boundary exception is one line of text (8.6.36, reviewer-r78 N4).
 *
 * Why the rule exists: the panel edits exceptions as a textarea (one per line) and splits on line breaks, so an
 * exception containing a line break could never round-trip — it silently became two exceptions on the next submit.
 * Boundary algebra refuses line breaks in the lists callers pass (`normalizeExceptions`).
 *
 * Since 8.6.42 (round 84, reviewer-r81 N6) the same rule guards the lowest choke point: `Store.#insertRevision`.
 * Every path that writes a boundary revision — direct `Store.write` / `Store.update`, `writeMany` imports, and every
 * algebra operation (including relax/tighten with only a strength, a resolve patch without exceptions, and a merge that
 * would inherit a legacy list) — ends there, so no new revision can be stored with a line break in its exceptions.
 * Rows written before 8.6.42 that already carry a line break remain readable, archivable and restorable; writing a new
 * revision over one is refused with this message until the caller supplies an explicit single-line list.
 *
 * @module dsh-loci/store/boundary-exceptions
 */

export const SINGLE_LINE_EXCEPTIONS_MESSAGE = 'exceptions must be single-line strings; pass one exception per array item';

/** True when any item of `list` contains CR or LF. Non-arrays are not this rule's concern. */
export function hasLineBreakExceptions(list) {
  return Array.isArray(list) && list.some((item) => /[\r\n]/.test(String(item)));
}

/**
 * Refuse a boundary row whose exceptions contain a line break. Other classes ignore `exceptions`, so they pass through
 * untouched (the field is only meaningful for boundaries).
 */
export function assertSingleLineExceptions(klass, exceptions) {
  if (klass !== 'boundary') return;
  if (hasLineBreakExceptions(exceptions)) throw new Error(SINGLE_LINE_EXCEPTIONS_MESSAGE);
}

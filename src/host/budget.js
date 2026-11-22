/**
 * The byte budget: how large a memory is allowed to be, as a function of where it sits on the axis.
 *
 * The axis already answers "how old/used is this" and "which region is it in". It did not answer the question a writer actually needs:
 * *how much room do I get?* Without that, `loci_revise action=compress` was a judgement with no reference point — the model had to
 * decide on its own that a memory was "too long", which is exactly the kind of unanchored decision that never fires.
 *
 * The shape of the answer follows the axis:
 *
 * - a memory at the entrance is new and possibly still growing, so it is allowed the most room;
 * - as it drifts left it is supposed to get denser; the allowance shrinks toward the habitat;
 * - past the compressing line the allowance is the **floor**, not zero: the point of compression is a shorter memory with the same
 *   meaning, so the budget must never ask for something that cannot hold the meaning.
 *
 * Two thresholds, mirroring how a written budget is used ("target ≤ 8 KB, review over 10 KB"): `suggested` is the point at which the
 * model should compress, `hard` is the point at which it must. Neither drives semantic revision — merge, modify and replace are
 * decisions about meaning, and a byte count has no business deciding those.
 *
 * Units are **UTF-8 bytes**, not characters: a CJK character costs 3 bytes, and a budget in characters would mean three different
 * sizes for the same number.
 */

/** Defaults, in one place so the tools, the panel and the docs cannot disagree. */
export const BUDGET_DEFAULTS = Object.freeze({
  /** Room at the entrance (new, still growing). 1500 B ≈ 500 CJK characters: one idea, stated fully. */
  anchorBytes: 1500,
  /** The floor the allowance never drops below (≈ 140 CJK characters). */
  floorBytes: 420,
  /** `hard = suggested × hardRatio`, rounded. */
  hardRatio: 4 / 3,
  /** How fast the allowance decays between the entrance and the habitat, in μ. */
  decay: 380,
});

/**
 * The budget at one axis position.
 *
 * @param p - position on the axis, in μ: `+entranceDepth` at the entrance, 0 at the habitat, negative to the left.
 * @param params - `{entranceDepth, anchorBytes, floorBytes, hardRatio, decay}`; missing values come from {@link BUDGET_DEFAULTS}.
 * @returns `{suggested, hard, clamped}` where `clamped` is `'anchor'`, `'floor'` or null.
 */
export function byteBudgetAt(p, params = {}) {
  const defaults = BUDGET_DEFAULTS;
  const anchorBytes = positive(params.anchorBytes, defaults.anchorBytes);
  const floorBytes = Math.min(positive(params.floorBytes, defaults.floorBytes), anchorBytes);
  const hardRatio = Math.max(1, positive(params.hardRatio, defaults.hardRatio));
  const decay = positive(params.decay, defaults.decay);
  // The anchor position is the axis's own entrance depth, so the budget and the regions cannot drift apart.
  const anchorP = positive(params.entranceDepth, 400);
  // The floor is reached at the compressing line (−0.6R), which is where "getting shorter" stops being a choice.
  const floorP = -0.6 * anchorP;

  const position = Number.isFinite(Number(p)) ? Number(p) : anchorP;
  let suggested;
  let clamped = null;
  if (position >= anchorP) {
    suggested = anchorBytes;
    clamped = 'anchor';
  } else if (position <= floorP) {
    suggested = floorBytes;
    clamped = 'floor';
  } else {
    const span = anchorBytes - floorBytes;
    suggested = floorBytes + span * Math.exp(-(anchorP - position) / decay);
  }

  const rounded = Math.max(floorBytes, Math.min(anchorBytes, Math.round(suggested)));
  return { suggested: rounded, hard: Math.round(rounded * hardRatio), clamped };
}

/** A positive number from config, or the fallback when the value is missing or nonsense. */
function positive(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * Where one memory stands against its budget.
 *
 * @param entry - `{bytes, p}` for one entry.
 * @param params - as {@link byteBudgetAt}.
 * @returns `{bytes, suggested, hard, over}` where `over` is `'none'`, `'suggested'` or `'hard'`; `bytes` is null when unknown.
 */
export function budgetFor(entry, params = {}) {
  const raw = entry?.bytes;
  const bytes = raw === null || raw === undefined || !Number.isFinite(Number(raw)) ? null : Number(raw);
  const { suggested, hard } = byteBudgetAt(entry?.p, params);
  let over = 'none';
  if (bytes !== null && bytes > hard) over = 'hard';
  else if (bytes !== null && bytes > suggested) over = 'suggested';
  return { bytes, suggested, hard, over };
}

/** Bytes of a string as UTF-8, which is what every limit here is measured in. */
export function utf8Bytes(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8');
}

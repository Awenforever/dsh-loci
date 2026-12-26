/**
 * The byte budget: how large a memory may be, as a function of where it sits on the axis.
 *
 * The axis already answers "how old and how used is this" and "which region is it in". It did not answer the question a writer
 * actually needs: *how much room do I get?* Without that number, `compress` was a judgement with no reference point — the model had to
 * decide on its own that a memory was "too long", and an unanchored decision of that kind never fires.
 *
 * The shape follows the axis:
 *
 * - a memory at the entrance is new and possibly still growing, so it gets the most room;
 * - as it drifts left it is meant to get denser, so the allowance decays toward the habitat;
 * - past the compressing line it stops at a **class floor**, because a procedure with steps and a one-sentence boundary cannot be held
 *   to the same length, and because compression is meant to shorten a memory rather than hollow it out.
 *
 * Position is `p`, not age. That is a deliberate choice with a cost worth stating: a recall moves an entry right, so a memory that is
 * used often regains room. The reason is that being used is evidence of value, and shrinking something the reader keeps asking for is
 * the wrong economy. The cost is that a frequently injected memory stays larger than its age alone would allow; the budget report
 * measures that case so the choice can be revisited with numbers instead of taste.
 *
 * Two thresholds, mirroring how a written budget is used ("target ≤ 8 KB, review over 10 KB"): `suggested` is where the model should
 * compress, `hard = suggested × ratio` is where it must. Neither drives semantic revision — merge, modify and replace are decisions
 * about meaning, and a byte count has no business deciding those.
 *
 * Units are **UTF-8 bytes**: a CJK character costs 3, so a budget in characters would mean three different sizes for one number.
 *
 * **Empirical prior v0 (2026-12-20).** The defaults are now fitted to the 228 live memories observed on 2026-12-19
 * (max body 1850 B; report-proposed anchor 1850, decay 349). The raw data fit proposed floors 150/150/100 B, which
 * would let compression hollow out a procedure; this first prior deliberately raises the floors to 300 (boundary),
 * 400 (episode) and 500 (procedure) until compression-use data exists. This is an explicit provisional choice, not a
 * calibrated truth: the default at the entrance is 1850 B and the decay is 349 μ, and `scripts/lab/budget-report.mjs`
 * remains how it is re-fitted. Revisit once budget-triggered compressions exist.
 */

/** Defaults, in one place so the tools, the panel and the docs cannot disagree. */
export const BUDGET_DEFAULTS = Object.freeze({
  /** Room at the entrance. 1850 B is the rounded-up largest body in the 228-entry 2026-12-19 live store. */
  anchorBytes: 1850,
  /** How fast the allowance decays between the entrance and the habitat, in μ. 349 is the 2026-12-19 report proposal. */
  decay: 349,
  /** `hard = suggested × hardRatio`. */
  hardRatio: 4 / 3,
  /** The floor for a class without its own entry. */
  floorBytes: 400,
  /**
   * Floors per class, in bytes.
   *
   * Empirical-prior-v0 floors (2026-12-20): boundary 300, episode 400, procedure 500. The raw data fit was
   * 150/150/100; those were deliberately raised so compression cannot hollow out a procedure or a one-sentence rule
   * before we have measured whether compressed memories stay useful. Configuration, not constants.
   */
  floorByClass: Object.freeze({ boundary: 300, episode: 400, procedure: 500 }),
});

/** The floor that applies to one class. */
export function floorFor(cls, params = {}) {
  const map = params.floorByClass ?? BUDGET_DEFAULTS.floorByClass;
  // 8.6.132: a floor entry is a finite number or a non-blank numeric string, like every other budget parameter.
  // `Number(map?.[cls])` used to turn `true` into a 1-byte floor and `[500]` into 500.
  const named = numeric(map?.[cls]);
  if (named !== null && named > 0) return named;
  const fallback = numeric(params.floorBytes ?? BUDGET_DEFAULTS.floorBytes);
  return fallback !== null && fallback > 0 ? fallback : BUDGET_DEFAULTS.floorBytes;
}

/**
 * The budget at one axis position, for one class of memory.
 *
 * @param p - position on the axis, in μ: `+entranceDepth` at the entrance, 0 at the habitat, negative to the left.
 * @param params - `{class, entranceDepth, anchorBytes, floorBytes, floorByClass, hardRatio, decay}`; missing values come from
 *   {@link BUDGET_DEFAULTS}.
 * @returns `{suggested, hard, floor, clamped}` where `clamped` is `'anchor'`, `'floor'` or null.
 */
export function byteBudgetAt(p, params = {}) {
  const defaults = BUDGET_DEFAULTS;
  const anchorBytes = positive(params.anchorBytes, defaults.anchorBytes);
  const floorRaw = floorFor(params.class, params);
  // A floor above the anchor would invert the curve; clamp it rather than produce nonsense.
  const floorBytes = Math.min(floorRaw, anchorBytes);
  const hardRatio = Math.max(1, positive(params.hardRatio, defaults.hardRatio));
  const decay = positive(params.decay, defaults.decay);
  // The anchor position is the axis's own entrance depth, so budget and regions cannot drift apart when the axis is recalibrated.
  const anchorP = positive(params.entranceDepth, 400);
  // The floor is reached at the compressing line (−0.6R), which is where "getting shorter" stops being a choice.
  const floorP = -0.6 * anchorP;

  // 8.6.125: only a finite number is a position. The old `Number.isFinite(Number(p)) ? Number(p) : anchorP` coerced
  // null / '' / [] / false to 0 and true to 1 — an untracked entry (p null, region 'unknown') was shown the habitat
  // budget 861 instead of the entrance allowance. Non-numbers now take the same fallback as NaN: the entrance anchor.
  const position = typeof p === 'number' && Number.isFinite(p) ? p : anchorP;
  let suggested;
  let clamped = null;
  if (position >= anchorP) {
    suggested = anchorBytes;
    clamped = 'anchor';
  } else if (position <= floorP) {
    suggested = floorBytes;
    clamped = 'floor';
  } else {
    suggested = floorBytes + (anchorBytes - floorBytes) * Math.exp(-(anchorP - position) / decay);
  }

  const rounded = Math.max(floorBytes, Math.min(anchorBytes, Math.round(suggested)));
  return { suggested: rounded, hard: Math.round(rounded * hardRatio), floor: floorBytes, clamped };
}

/** A finite number or a non-blank numeric string, or null for anything else (8.6.132). */
function numeric(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && value.trim() !== '') {
    const number = Number(value);
    return Number.isFinite(number) ? number : null;
  }
  return null;
}

/**
 * A positive number from config, or the fallback when the value is missing or nonsense.
 * 8.6.132: only a finite number or a non-blank numeric string counts. `Number(value)` used to turn `true` into 1
 * (anchorBytes 1 → a 1-byte allowance; hardRatio 1; decay 1; entranceDepth 1) and `[5000]` into 5000.
 */
function positive(value, fallback) {
  const number = numeric(value);
  return number !== null && number > 0 ? number : fallback;
}

/**
 * Where one memory stands against its budget.
 *
 * @param entry - `{bytes, p, class}` for one entry.
 * @param params - as {@link byteBudgetAt}; `entry.class` is used when `params.class` is absent.
 * @returns `{bytes, suggested, hard, floor, over}` where `over` is `'none'`, `'suggested'` or `'hard'`; `bytes` is null when unknown.
 */
export function budgetFor(entry, params = {}) {
  const raw = entry?.bytes;
  // 8.6.125: bytes is a finite number or a non-blank numeric string; booleans, arrays, objects and blank strings are
  // not byte counts. `Number(raw)` used to turn true into 1 byte and [] into 0, which could hide an over-budget row.
  const bytes =
    typeof raw === 'number' && Number.isFinite(raw)
      ? raw
      : typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw))
        ? Number(raw)
        : null;
  const cls = params.class ?? entry?.class;
  const { suggested, hard, floor } = byteBudgetAt(entry?.p, { ...params, class: cls });
  let over = 'none';
  if (bytes !== null && bytes > hard) over = 'hard';
  else if (bytes !== null && bytes > suggested) over = 'suggested';
  return { bytes, suggested, hard, floor, over };
}

/** Bytes of a string as UTF-8, which is what every limit here is measured in. */
export function utf8Bytes(text) {
  return Buffer.byteLength(typeof text === 'string' ? text : '', 'utf8');
}

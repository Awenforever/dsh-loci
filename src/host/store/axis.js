/**
 * The signed axis: where an entry sits, and what moves it.
 *
 * `docs/AXIS.md` defines the model and `docs/MEMORY-UNITS.md` §3 motivates it. This module is the only place
 * the arithmetic lives, so the renderer, the store and the calibration script cannot disagree about it.
 *
 * ```
 * 遗忘 ←———— − ————← 0 ←———— 修剪 ————← + ←———— 新记忆在这里落下 (+R)
 * ```
 *
 * Three moves, and they must stay distinct:
 *
 *   1. **creation** puts an entry at the entrance `+R`, not at the habitat. A memory nobody has used yet is
 *      in a different situation from one that was just needed, and the old code could not tell them apart
 *      because all three events wrote the same column.
 *   2. **time** moves every entry left by one per μ, unconditionally. This is what guarantees termination:
 *      no entry can be pinned in place by being popular.
 *   3. **recall** moves it right by `δ(p)`, large near 0 and small far away, with a floor so that nothing
 *      becomes permanently unreachable.
 *
 * Position is never stored as a live value. It is evaluated from an anchor pair, so time costs no writes:
 *
 * ```
 * p_now = p_base - (muNow - mu_base)
 * ```
 * @module dsh-loci/store/axis
 */

/**
 * Defaults for the four parameters.
 *
 * **Uncalibrated, but not arbitrary.** They pair the rate the store measures about itself under the v10
 * driver (`muPerDay` 30 μ per working day) with lifespans a person would recognise. Everything below is
 * that rate multiplied by a span. (8.6.125: the numbers in this comment were corrected to the shipped
 * values; earlier drafts still named a 2000 μ entrance and a ~580 μ/day rate that the code no longer uses.)
 *
 * - `entranceDepth` 400 → a written memory reaches the habitat in ~13.3 days and the forgotten end in ~26.7,
 *   which is the window in which a rule written last week is still expected to matter.
 * - `recallBase` 30 with `recallScale` 100 → one recall at the habitat is worth up to 30 μ, decaying with
 *   distance; `rescueDepth()` lands near 23 μ (about three quarters of a working day at ~30 μ/day).
 * - `recallFloor` 0.1 → at p = −5000 the curve alone gives 30 · e^(−50) ≈ 6e-21; the floor keeps one recall
 *   worth at least 0.1 μ. Without it `docs/MEMORY-UNITS.md` §7.1's abyss returns: a rarely used but important
 *   rule could sink past the point where any number of recalls brings it back.
 *
 * **`docs/AXIS.md` §4 says `R` must be measured by "one bulk ingest must not disturb the working set", and
 * that measurement has not been made.** What is here is a rate-derived estimate, labelled as such wherever a
 * person sees it. The first version used `R = 100` — two orders of magnitude short, giving a memory a
 * working life of *0.3 days*, shorter than the session that created it.
 */
export const AXIS_DEFAULTS = Object.freeze({
  /** Depth of the entrance: a new entry starts here and takes this many μ to reach the habitat. */
  entranceDepth: 400,
  /**
   * Recall amplitude at p = 0.
   *
   * Set so `rescueDepth()` lands near 23 μ — about three quarters of a working day at the measured rate of
   * ~30 μ/day. A memory neglected for less than a day comes back with one use; one neglected for a week needs
   * many. That gap is the point: `MEMORY-UNITS.md` §3.1 requires that "used once" and "used constantly" never
   * look the same.
   */
  recallBase: 30,
  /** How fast the amplitude decays with distance: δ = base · exp(−|p| / scale). */
  recallScale: 100,
  /** Floor on recall amplitude. It must stay above zero or the abyss in MEMORY-UNITS §7.1 returns. */
  recallFloor: 0.1,
  /** μ the clock advances per working day, measured from the live store under the v10 driver. */
  muPerDay: 30,
});

/**
 * 8.6.126: a parameter value as a finite number — a finite number or a non-blank numeric string; everything else
 * (null, undefined, NaN, ±Infinity, booleans, arrays, objects, non-numeric strings) uses the fallback. Before this,
 * `Number(parameters.recallBase ?? 30)` turned NaN / 'abc' into NaN and `true` into 1, so recallBoost() and
 * recallDisplacement() returned NaN, anchorAfterRecall() wrote NaN anchors, rescueDepth() walked to its -1e6 bound
 * and describeAxis() printed "NaN d".
 */
function finiteParam(value, fallback) {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value))) return Number(value);
  return fallback;
}

/** A positive finite parameter, or the fallback when it is missing, non-numeric or <= 0. */
function positiveParam(value, fallback) {
  const n = finiteParam(value, fallback);
  return n > 0 ? n : fallback;
}

/**
 * Evaluate an entry's current position.
 *
 * @param anchor - `{pBase, muBase}` as stored.
 * @param muNow - the store's clock.
 * @returns the signed position, or `null` when the row predates the axis (caller decides what to do).
 */
export function positionOf(anchor, muNow) {
  const pBase = anchor?.pBase;
  const muBase = anchor?.muBase;
  // `Number(null)` is 0, not NaN — a bare `Number.isFinite(Number(x))` check therefore accepts a missing
  // anchor and reports the entry as sitting at whatever the arithmetic produces from zero. The presence
  // check has to come first, or "no position" silently becomes "position 0".
  if (pBase === null || pBase === undefined || muBase === null || muBase === undefined) return null;
  // 8.6.125: an unreadable clock means "no position", not NaN. `positionOf(anchor, NaN)` used to return NaN, which
  // then flowed into comparisons and reports as neither a number nor null; null is the documented "cannot evaluate".
  // Only a finite number or a non-blank numeric string is a clock reading: `Number([]) === 0` and `Number(true) === 1`
  // used to be accepted as μ=0 / μ=1. A missing / unreadable clock now returns null for every shape.
  const base = Number(pBase);
  const from = Number(muBase);
  const now = typeof muNow === 'number' ? muNow : typeof muNow === 'string' && muNow.trim() !== '' ? Number(muNow) : NaN;
  if (!Number.isFinite(base) || !Number.isFinite(from) || !Number.isFinite(now)) return null;
  const position = base - (now - from);
  // `-0` is a real JavaScript value and an absurd position: "exactly at the habitat" has no sign. Normalising
  // it here keeps every comparison downstream (`=== 0`, region boundaries) from depending on which branch
  // produced the zero.
  return position === 0 ? 0 : position;
}

/**
 * The anchor pair for a newly created entry: at the entrance, as of now.
 *
 * @param muNow - the store's clock (a finite number or non-blank numeric string).
 * @param entranceDepth - `R`; a missing / non-numeric / non-positive value uses the default.
 * @returns `{pBase, muBase}`, or `null` when `muNow` is not a readable clock.
 */
export function anchorForCreation(muNow, entranceDepth = AXIS_DEFAULTS.entranceDepth) {
  const clock = finiteParam(muNow, NaN);
  if (!Number.isFinite(clock)) return null;
  return { pBase: positiveParam(entranceDepth, AXIS_DEFAULTS.entranceDepth), muBase: clock };
}

/**
 * The raw recall curve: how much displacement a single recall is *worth* at position `p`.
 *
 * This is the curve before any capping. It is kept separate because the shape is what `docs/AXIS.md` §2.3
 * documents and what the tests pin down; `anchorAfterRecall` decides how much of it an entry actually gets.
 *
 * **Shape: exponential, and why not a log.** The brief said "roughly logarithmic"; the exact function is a
 * design choice. Exponential is chosen because it makes the *cost* of neglect grow geometrically, which is the
 * behaviour that matters:
 *
 *  - every **347 μ** of extra age doubles the number of recalls needed to bring an entry back
 *    (`scale · ln 2`), so the curve has a half-life a person can reason about;
 *  - at the habitat one recall is worth `recallBase`; at the entrance it is worth `recallBase · e^(−R/scale)`,
 *    small enough that "used once" never looks like "used constantly".
 *
 * A logarithmic decay would fall *slower* than this in the middle of the axis: rescuing an entry 1000 μ out
 * would take ~15 recalls instead of ~25. Neither number is measurable with today's data, so the tie is broken
 * by interpretability rather than by pretending there is a measurement. `scripts/diag/recall-curve-compare.mjs`
 * prints both.
 *
 * @param p - current position (a non-finite / non-numeric position counts as the habitat, 0).
 * @param parameters - overrides for `recallBase`, `recallScale`, `recallFloor`; non-numeric values use the defaults,
 *   negative values are clamped (base 0, scale 1e-6, floor 0). Numeric strings are accepted.
 * @returns the (positive) displacement the curve is worth.
 */
export function recallBoost(p, parameters = {}) {
  const base = Math.max(0, finiteParam(parameters.recallBase, AXIS_DEFAULTS.recallBase));
  const scale = Math.max(1e-6, finiteParam(parameters.recallScale, AXIS_DEFAULTS.recallScale));
  const floor = Math.max(0, finiteParam(parameters.recallFloor, AXIS_DEFAULTS.recallFloor));
  const position = finiteParam(p, 0);
  const curve = base * Math.exp(-Math.abs(position) / scale);
  return Math.max(floor, curve);
}

/**
 * How far right a recall actually moves an entry, given where it is.
 *
 * ```
 * p >= 0        →  0            (already at or right of the habitat; a recall has nothing to rescue)
 * p <  0        →  min(|p|, max(δ_min, δ_base · e^(−|p| / scale)))
 * ```
 *
 * **The cap at `|p|` is the whole design.** Without it the equilibrium of "time pushes left, recall pushes
 * right" sits *right* of the habitat, and the more often an entry is used the further right it sits:
 *
 * | recalled every | equilibrium position |
 * |---|---|
 * | 5 μ  | ≈ 1630 μ — deep in the entrance |
 * | 50 μ | ≈ 478 μ — the digestion zone |
 *
 * That inverts the axis. The entrance means "just arrived, not yet digested"; a memory injected 300 times is
 * the most digested thing in the store. Capping the pull at the distance to the habitat gives instead:
 * an entry at 0 that is used constantly **stays at 0**, and one that stops being used starts sinking from 0
 * like everything else. Frequent use stops ageing the entry; it does not make it newer.
 *
 * A consequence worth stating: recall does **not** overshoot into the digestion zone, so `MEMORY-UNITS.md`
 * §3.1's "a recalled memory must cross the digestion zone again" no longer describes the dynamics. Nothing
 * needs to re-digest, because nothing is pushed back in.
 *
 * @param p - current position.
 * @param parameters - curve overrides plus `entranceDepth`.
 * @returns the displacement, always `>= 0` and never more than the distance to the habitat.
 */
export function recallDisplacement(p, parameters = {}) {
  const position = finiteParam(p, 0);
  if (position >= 0) return 0;
  return Math.min(Math.abs(position), recallBoost(position, parameters));
}

/**
 * The anchor pair after a recall.
 *
 * @param anchor - current `{pBase, muBase}`; an anchor without a position is first placed at the habitat (0).
 * @param muNow - the store's clock (a finite number or non-blank numeric string); an unreadable clock returns `null`
 *   rather than writing an anchor stamped with NaN (8.6.126).
 * @param parameters - recall parameters (`recallBase`, `recallScale`, `recallFloor`); invalid values use the defaults.
 * @returns `{pBase, muBase, from, to, boost}` — the new anchor plus what happened, for the audit; `null` when `muNow`
 *   is unreadable.
 */
export function anchorAfterRecall(anchor, muNow, parameters = {}) {
  const clock = finiteParam(muNow, NaN);
  if (!Number.isFinite(clock)) return null;
  const current = positionOf(anchor, muNow) ?? 0;
  const boost = recallDisplacement(current, parameters);
  return { pBase: current + boost, muBase: clock, from: current, to: current + boost, boost };
}

/**
 * Convert a pre-v9 row into an anchor.
 *
 * The old column held the μ at which the entry was last touched by anything, so `muNow - muTouched` was its
 * distance from the working set. On the new axis that number reads as **how far the entry has already
 * travelled left** — but from where it started depends on whether it was ever used, and the old schema
 * recorded that separately in `inject_count`:
 *
 * - **Never injected** — it fell in at the entrance and has been drifting ever since:
 *   `p = R - distance`.
 * - **Injected at least once** — it has already been brought to the working set at least once, so its last
 *   touch is best read as the moment it was at the habitat. Its position is the drift since then:
 *   `p = -distance`.
 *
 * The first version used the first rule for everything, and the live store came out with 35 of 45 entries at
 * the entrance — including one injected 442 times, which the axis then described as "brand new, never
 * digested". A memory used hundreds of times is the most settled thing in the store; putting it at the
 * entrance inverted the one distinction the axis exists to make.
 *
 * **What this still cannot recover**: how *many* times an entry was recalled before its last one. The old
 * schema kept only the final stamp, so the shape of the journey is gone. The new dynamics rebuild it from
 * here — a needed entry climbs back toward the habitat the next time it is recalled.
 *
 * @param muTouched - the old column, or null; anything other than a finite number or non-blank numeric string (or a
 *   stamp <= 0) is treated as "no history" (distance 0), as the v7 sentinel 0 always was (8.6.127).
 * @param muNow - the store's clock (a finite number or non-blank numeric string); an unreadable clock returns `null`
 *   rather than an inferred anchor stamped with NaN (8.6.127).
 * @param entranceDepth - `R`; a missing / non-numeric / non-positive value uses the default.
 * @param options - `injected`: whether the entry has ever been injected.
 * @returns `{pBase, muBase, inferred: true, distance, fromEntrance}`, or `null` when `muNow` is unreadable.
 */
export function anchorFromLegacy(muTouched, muNow, entranceDepth = AXIS_DEFAULTS.entranceDepth, options = {}) {
  // 8.6.127: `Number(...)` used to coerce true into a touched stamp of 1 μ and NaN / 'abc' clocks or entrance depths
  // into NaN anchors (or negative R into a negative entrance). The same finiteParam / positiveParam guards as the
  // other exported helpers now apply here and in axisRegion().
  const clock = finiteParam(muNow, NaN);
  if (!Number.isFinite(clock)) return null;
  const entrance = positiveParam(entranceDepth, AXIS_DEFAULTS.entranceDepth);
  const touched = finiteParam(muTouched, 0);
  // A stamp of 0 is the v7 migration's "no history" sentinel, not μ zero.
  const distance = touched > 0 ? Math.max(0, clock - touched) : 0;
  const fromEntrance = options.injected !== true;
  return {
    pBase: fromEntrance ? entrance - distance : -distance,
    muBase: clock,
    inferred: true,
    distance,
    fromEntrance,
  };
}

/**
 * The deepest position from which one recall returns an entry to the habitat.
 *
 * This is the axis's most quotable number: it converts four abstractions (`R`, base, scale, floor) into one
 * sentence a person can check against their own experience — *"a memory left alone for more than about four
 * hours cannot be recovered by being used once."* If that sentence is wrong, the parameters are wrong, and
 * nobody has to read the formula to notice.
 *
 * Solved numerically because the fixed point `p + δ(p) = 0` has no closed form.
 *
 * @param parameters - axis parameter overrides.
 * @returns the depth as a negative position, or 0 if even the habitat cannot reach zero.
 */
export function rescueDepth(parameters = {}) {
  let deepest = 0;
  let p = 0;
  // Walk left while a recall from there still arrives at or past zero.
  while (p > -1e6) {
    p -= 1;
    if (p + recallBoost(p, parameters) < 0) break;
    deepest = p;
  }
  return deepest;
}

/**
 * The axis in one line, for `doctor` and the panel.
 *
 * An uncalibrated parameter set is only honest if the person reading it can see what it implies.
 *
 * @param parameters - axis parameter overrides.
 * @returns a sentence naming the lifespan, the rescue depth and the calibration state.
 */
export function describeAxis(parameters = {}) {
  // 8.6.126: invalid entranceDepth / muPerDay used to print "R NaN μ" or "NaN d" / "~NaN h"; muPerDay 0 was clamped to
  // 1 and printed hundreds of days. A non-positive or non-numeric value now uses the shipped default.
  const entrance = positiveParam(parameters.entranceDepth, AXIS_DEFAULTS.entranceDepth);
  const perDay = Math.max(1, positiveParam(parameters.muPerDay, AXIS_DEFAULTS.muPerDay));
  const rescue = rescueDepth(parameters);
  const days = (mu) => (mu / perDay).toFixed(1);
  return (
    `R ${entrance} μ (habitat in ${days(entrance)} d, forgotten in ${days(2 * entrance)} d) · ` +
    `one recall rescues ${Math.abs(rescue)} μ (~${(Math.abs(rescue) / perDay * 24).toFixed(1)} h) · ` +
    'parameters rate-derived, NOT measured (docs/AXIS.md §4)'
  );
}

/**
 * Which region of the axis a position falls in.
 *
 * The regions are the model's own, not the four distance bands that preceded them: a band called "fresh" no
 * longer means anything once the entrance is a place rather than a small distance.
 *
 * @param p - signed position (a finite number or non-blank numeric string; anything else is `'unknown'`).
 * @param entranceDepth - `R`; a missing / non-numeric / non-positive value uses the default.
 * @returns `'entrance' | 'digesting' | 'habitat' | 'compressing' | 'forgotten' | 'unknown'`.
 */
export function axisRegion(p, entranceDepth = AXIS_DEFAULTS.entranceDepth) {
  // 8.6.127: an invalid entranceDepth used to turn every comparison false and report 'forgotten' for any finite
  // position (and a negative / zero R reported 'entrance' for 0); `true` was accepted as position 1.
  const entrance = positiveParam(entranceDepth, AXIS_DEFAULTS.entranceDepth);
  const position = finiteParam(p, NaN);
  if (!Number.isFinite(position)) return 'unknown';
  if (position >= entrance * 0.6) return 'entrance';
  if (position > entrance * 0.05) return 'digesting';
  if (position >= -entrance * 0.05) return 'habitat';
  if (position >= -entrance * 0.6) return 'compressing';
  return 'forgotten';
}

/** Ordered region names, newest to oldest end. Used for stable display ordering. */
export const AXIS_REGIONS = Object.freeze(['entrance', 'digesting', 'habitat', 'compressing', 'forgotten']);

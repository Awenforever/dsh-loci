import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { byteBudgetAt, budgetFor } from '../../src/host/budget.js';
import { positionOf, describeAxis } from '../../src/host/store/axis.js';
import { deriveBandEdges, muBand } from '../../src/host/store/mu.js';

/**
 * Round 175 (8.6.125) — fixes for the five observations recorded by the E294 read-only axis/budget review
 * (probe-axis-budget-r174.mjs on the 8.6.124 source):
 *   1. budgetFor({ p: null }) treated p as 0 (Number(null)) and showed the habitat budget 861 — while muPositions
 *      labels an untracked row (p null) region 'unknown'. byteBudgetAt now accepts only a finite number as a position;
 *      everything else (null, undefined, booleans, arrays, objects, strings, NaN, ±Infinity) uses the entrance anchor.
 *   2. budgetFor({ bytes: true }) became 1 byte and bytes: [] became 0 via Number(raw). Only a finite number or a
 *      non-blank numeric string is a byte count now; booleans / arrays / objects / blank strings / NaN → bytes null.
 *   3. positionOf(anchor, NaN) returned NaN instead of null when only muNow was non-numeric. An unreadable clock now
 *      gives null, the documented "cannot evaluate".
 *   4. deriveBandEdges([0..18, NaN]) produced cool: NaN (fresh 4.75, active 9.5), after which muBand said 'cold' for
 *      every position above active. Non-finite distances are filtered before the 20-sample rule.
 *   5. axis.js JSDoc still named 2000 μ / recallBase 120 / recallScale 500 / recallFloor 1 / ~580 μ per day while the
 *      shipped AXIS_DEFAULTS are 400 / 30 / 100 / 0.1 / 30 μ per day. The comment block is corrected.
 */
const ENTR = { suggested: 1850, hard: 2467, floor: 400, clamped: 'anchor' };

test('byteBudgetAt accepts only a finite number as a position: null / undefined / booleans / arrays / objects / strings / NaN / ±Infinity all use the entrance anchor (p null no longer becomes habitat 0)', () => {
  for (const p of [null, undefined, true, false, '', '0', '120', [], [0], {}, { p: 1 }, NaN, Infinity, -Infinity]) {
    assert.deepEqual(byteBudgetAt(p, { class: 'episode' }), ENTR, `p=${JSON.stringify(p)} → entrance anchor`);
  }
  assert.deepEqual(byteBudgetAt(400, { class: 'episode' }), ENTR);
  assert.deepEqual(byteBudgetAt(500, { class: 'episode' }), ENTR, 'beyond the entrance clamps to the anchor');
  const mid = byteBudgetAt(0, { class: 'episode' });
  assert.equal(mid.suggested, 861); assert.equal(mid.hard, 1148); assert.equal(mid.clamped, null);
  const floor = byteBudgetAt(-240, { class: 'episode' });
  assert.equal(floor.suggested, 400); assert.equal(floor.clamped, 'floor');
});

test('budgetFor: p null behaves like p undefined / p at the entrance (not habitat); bytes accepts a finite number or a numeric string only — booleans, arrays, objects, blank strings and NaN are unknown (bytes null, over none)', () => {
  const fromNull = budgetFor({ bytes: 1500, p: null, class: 'episode' });
  const fromUndef = budgetFor({ bytes: 1500, p: undefined, class: 'episode' });
  const fromEntrance = budgetFor({ bytes: 1500, p: 400, class: 'episode' });
  assert.deepEqual(fromNull, fromUndef);
  assert.deepEqual(fromNull, fromEntrance);
  assert.equal(fromNull.suggested, 1850); assert.equal(fromNull.hard, 2467); assert.equal(fromNull.over, 'none');
  for (const bad of [true, false, [], [5000], ['100'], {}, '', '   ', 'abc', NaN, Infinity, -Infinity, null, undefined]) {
    const r = budgetFor({ bytes: bad, p: 0, class: 'episode' });
    assert.equal(r.bytes, null, `bytes ${JSON.stringify(bad)} is unknown`);
    assert.equal(r.over, 'none', `bytes ${JSON.stringify(bad)} is never over`);
  }
  assert.equal(budgetFor({ bytes: '100', p: 0, class: 'episode' }).bytes, 100, 'numeric string accepted');
  assert.equal(budgetFor({ bytes: ' 100 ', p: 0, class: 'episode' }).bytes, 100);
  assert.equal(budgetFor({ bytes: 0, p: 0, class: 'episode' }).bytes, 0);
  assert.equal(budgetFor({ bytes: 861, p: 0, class: 'episode' }).over, 'none');
  assert.equal(budgetFor({ bytes: 862, p: 0, class: 'episode' }).over, 'suggested');
  assert.equal(budgetFor({ bytes: 1149, p: 0, class: 'episode' }).over, 'hard');
});

test('positionOf: an unreadable clock (muNow null / undefined / NaN / non-numeric) returns null, not NaN; finite clocks and numeric strings still evaluate; -0 stays normalised', () => {
  const anchor = { pBase: 400, muBase: 1000 };
  for (const bad of [null, undefined, NaN, 'abc', {}, [], true]) {
    assert.equal(positionOf(anchor, bad), null, `muNow=${JSON.stringify(bad)} → null`);
  }
  assert.equal(positionOf(anchor, 1000), 400);
  assert.equal(positionOf(anchor, 1030), 370);
  assert.equal(positionOf(anchor, '1000'), 400, 'numeric string clock still evaluates');
  assert.equal(positionOf(anchor, Infinity), null);
  assert.equal(positionOf({ pBase: 100, muBase: 0 }, 100), 0);
  assert.equal(Object.is(positionOf({ pBase: 100, muBase: 0 }, 100), -0), false);
  assert.equal(positionOf({ pBase: null, muBase: 1000 }, 1000), null);
  assert.equal(positionOf(null, 1000), null);
});

test('deriveBandEdges ignores non-finite distances before the 20-sample rule: a poisoned sample falls back to the fixed edges instead of cool: NaN; clean samples and 20 finite values among 21 still derive', () => {
  const clean = Array.from({ length: 20 }, (_, i) => i);
  const derived = deriveBandEdges(clean);
  assert.deepEqual(derived, { fresh: 4.75, active: 9.5, cool: 18.05, derived: true });
  assert.deepEqual(deriveBandEdges(Array.from({ length: 19 }, (_, i) => i)), { fresh: 5, active: 50, cool: 500, derived: false });
  for (const poison of [NaN, undefined, null, 'abc', Infinity, -Infinity, {}, []]) {
    const edges = deriveBandEdges([...clean.slice(0, 19), poison]);
    assert.deepEqual(edges, { fresh: 5, active: 50, cool: 500, derived: false }, `19 finite + ${JSON.stringify(poison)} → fixed`);
    assert.equal(muBand(100, edges), 'cool', '100 μ is cool under the fixed edges, not forced to cold by a NaN edge');
  }
  assert.deepEqual(deriveBandEdges(Array(20).fill(NaN)), { fresh: 5, active: 50, cool: 500, derived: false });
  assert.deepEqual(deriveBandEdges([...clean.slice(0, 19), NaN, 19]), derived, '21 entries with 20 finite values derive from the finite ones');
  assert.deepEqual(deriveBandEdges(clean.map(String)), { fresh: 5, active: 50, cool: 500, derived: false }, 'strings are not distances');
  assert.deepEqual(deriveBandEdges(null), { fresh: 5, active: 50, cool: 500, derived: false });
  assert.equal(muBand(1000, derived), 'cold');
  assert.equal(muBand(18.05, derived), 'cold');
  assert.equal(muBand(18.04, derived), 'cool');
});

test('axis.js JSDoc states the shipped defaults (entranceDepth 400 / recallBase 30 / recallScale 100 / recallFloor 0.1 / muPerDay 30) and no longer carries the stale 2000 / 120 / 500 / 1 / 580 numbers', () => {
  const src = readFileSync(new URL('../../src/host/store/axis.js', import.meta.url), 'utf8');
  for (const good of ['`entranceDepth` 400 →', '~13.3 days', '~26.7', '`recallBase` 30 with `recallScale` 100', '`recallFloor` 0.1 →', '`muPerDay` 30 μ per working day']) {
    assert.ok(src.includes(good), `axis.js JSDoc mentions ${good}`);
  }
  for (const stale of ['entranceDepth` 2000', 'recallBase` 120', 'recallBase 120', 'recallScale` 500', 'recallScale 500', 'recallFloor` 1 →', 'recallFloor 1 →', '~580 μ per day', '~1160 μ', 'gives 0.005']) {
    assert.equal(src.includes(stale), false, `stale JSDoc text gone: ${stale}`);
  }
  const line = describeAxis();
  assert.ok(line.includes('R 400 μ (habitat in 13.3 d, forgotten in 26.7 d)'), line);
  assert.ok(line.includes('one recall rescues 23 μ (~18.4 h)'), line);
  assert.ok(line.includes('parameters rate-derived, NOT measured'), line);
});

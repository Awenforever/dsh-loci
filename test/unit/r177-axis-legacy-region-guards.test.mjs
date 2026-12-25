import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchorFromLegacy, axisRegion } from '../../src/host/store/axis.js';

/**
 * Round 177 (8.6.127) — the last two exported axis helpers reject malformed inputs.
 *
 * Observed on the 8.6.126 source via probe-axis-rest-r177.mjs (pure functions):
 *   anchorFromLegacy(500, NaN | 'abc') -> { pBase:NaN, muBase:NaN, distance:NaN, ... } (JSON null);
 *   anchorFromLegacy(500, 1000, NaN | 'abc', {injected:false}) -> pBase NaN; R -400 -> pBase -900;
 *   anchorFromLegacy(true, 1000) treated `true` as a touched stamp of 1 μ -> distance 999, pBase -599;
 *   axisRegion(0 | 400, NaN) and axisRegion(-1000, 'abc') -> 'forgotten' for every finite position (comparisons with
 *   NaN are all false); axisRegion(0, -400) / (0, 0) -> 'entrance'; axisRegion(true, 400) treated true as position 1.
 * Now: an unreadable clock returns null; invalid / non-positive entranceDepth uses the default R (400); non-numeric
 * muTouched is "no history" (distance 0); non-numeric position is 'unknown'; booleans are neither positions nor stamps.
 */
const R = 400;

test('anchorFromLegacy: valid inputs keep the inferred anchor; numeric strings equal numbers; a zero / future / bad stamp means no history', () => {
  assert.deepEqual(anchorFromLegacy(500, 1000, R, { injected: true }), { pBase: -500, muBase: 1000, inferred: true, distance: 500, fromEntrance: false });
  assert.deepEqual(anchorFromLegacy(500, 1000, R, { injected: false }), { pBase: -100, muBase: 1000, inferred: true, distance: 500, fromEntrance: true });
  assert.deepEqual(anchorFromLegacy(500, 1000, R, {}), { pBase: -100, muBase: 1000, inferred: true, distance: 500, fromEntrance: true });
  assert.deepEqual(anchorFromLegacy('500', 1000, R, { injected: true }), { pBase: -500, muBase: 1000, inferred: true, distance: 500, fromEntrance: false }, 'numeric string stamp');
  assert.deepEqual(anchorFromLegacy(500, '1000', R, { injected: true }), { pBase: -500, muBase: 1000, inferred: true, distance: 500, fromEntrance: false }, 'numeric string clock');
  assert.deepEqual(anchorFromLegacy(500, 1000, '400', { injected: false }), { pBase: -100, muBase: 1000, inferred: true, distance: 500, fromEntrance: true }, 'numeric string R');
  for (const touched of [0, -50, 1200, null, undefined, 'abc', true, false, {}, [], NaN, Infinity, -Infinity, '']) {
    const a = anchorFromLegacy(touched, 1000, R, { injected: false });
    assert.deepEqual(a, { pBase: 400, muBase: 1000, inferred: true, distance: 0, fromEntrance: true }, `touched=${JSON.stringify(touched)} means no history`);
    const b = anchorFromLegacy(touched, 1000, R, { injected: true });
    assert.ok(b.distance === 0 && b.fromEntrance === false && (b.pBase === 0 || Object.is(b.pBase, -0)), `touched=${JSON.stringify(touched)} injected → distance 0`);
  }
});

test('anchorFromLegacy: an unreadable clock returns null instead of an anchor stamped with NaN; finite numbers and numeric strings still evaluate', () => {
  for (const badClock of [NaN, 'abc', undefined, null, true, false, {}, [], Infinity, -Infinity, '', '   ']) {
    assert.equal(anchorFromLegacy(500, badClock, R, { injected: true }), null, `muNow=${JSON.stringify(badClock)} → null`);
    assert.equal(anchorFromLegacy(500, badClock), null, `muNow=${JSON.stringify(badClock)} (default R) → null`);
  }
  assert.equal(anchorFromLegacy(500, 1000).muBase, 1000);
  assert.equal(anchorFromLegacy(500, '1000').muBase, 1000);
});

test('anchorFromLegacy: invalid or non-positive entranceDepth uses the default 400; a positive override still works', () => {
  const expected = { pBase: -100, muBase: 1000, inferred: true, distance: 500, fromEntrance: true };
  for (const badDepth of [NaN, 'abc', 0, -400, true, false, {}, [], Infinity, -Infinity, '', '   ']) {
    assert.deepEqual(anchorFromLegacy(500, 1000, badDepth, { injected: false }), expected, `entranceDepth=${JSON.stringify(badDepth)} → default R`);
  }
  assert.deepEqual(anchorFromLegacy(500, 1000, 250, { injected: false }), { pBase: -250, muBase: 1000, inferred: true, distance: 500, fromEntrance: true });
  assert.deepEqual(anchorFromLegacy(500, 1000, '250', { injected: false }), { pBase: -250, muBase: 1000, inferred: true, distance: 500, fromEntrance: true });
});

test('axisRegion: default boundaries are unchanged (240 / 20 / -20 / -240) and non-numeric positions are unknown, not coerced from booleans', () => {
  assert.equal(axisRegion(400), 'entrance');
  assert.equal(axisRegion(240), 'entrance');
  assert.equal(axisRegion(239.99), 'digesting');
  assert.equal(axisRegion(20.01), 'digesting');
  assert.equal(axisRegion(20), 'habitat');
  assert.equal(axisRegion(0), 'habitat');
  assert.equal(axisRegion(-20), 'habitat');
  assert.equal(axisRegion(-20.01), 'compressing');
  assert.equal(axisRegion(-240), 'compressing');
  assert.equal(axisRegion(-240.01), 'forgotten');
  assert.equal(axisRegion(-1000), 'forgotten');
  for (const badPos of ['abc', NaN, undefined, null, true, false, {}, [], Infinity, -Infinity, '']) {
    assert.equal(axisRegion(badPos, R), 'unknown', `p=${JSON.stringify(badPos)} → unknown`);
  }
  assert.equal(axisRegion(239, '400'), 'digesting', 'numeric string R still accepted');
  assert.equal(axisRegion('239', 400), 'digesting', 'numeric string position still accepted');
});

test('axisRegion: invalid or non-positive entranceDepth uses the default 400 instead of reporting every position as forgotten / entrance', () => {
  for (const badDepth of [NaN, 'abc', 0, -400, true, false, {}, [], Infinity, -Infinity, '', '   ']) {
    assert.equal(axisRegion(0, badDepth), 'habitat', `R=${JSON.stringify(badDepth)}: 0 is habitat`);
    assert.equal(axisRegion(400, badDepth), 'entrance', `R=${JSON.stringify(badDepth)}: 400 is entrance`);
    assert.equal(axisRegion(-1000, badDepth), 'forgotten', `R=${JSON.stringify(badDepth)}: -1000 is forgotten`);
    assert.equal(axisRegion(240, badDepth), 'entrance', `R=${JSON.stringify(badDepth)}: 240 boundary`);
    assert.equal(axisRegion(-240.01, badDepth), 'forgotten', `R=${JSON.stringify(badDepth)}: -240.01 boundary`);
  }
  assert.equal(axisRegion(250, 500), 'digesting', 'valid override R=500: 250 is below 300');
  assert.equal(axisRegion(300, 500), 'entrance');
  assert.equal(axisRegion(25, 500), 'habitat', 'R=500: 25 is the +5% boundary and still habitat');
  assert.equal(axisRegion(26, 500), 'digesting');
  assert.equal(axisRegion(-300.01, 500), 'forgotten');
  assert.equal(axisRegion(250, '500'), 'digesting', 'numeric string R');
});

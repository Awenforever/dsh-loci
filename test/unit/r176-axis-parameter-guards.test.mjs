import assert from 'node:assert/strict';
import { test } from 'node:test';
import { anchorAfterRecall, anchorForCreation, describeAxis, recallBoost, recallDisplacement, rescueDepth } from '../../src/host/store/axis.js';

/**
 * Round 176 (8.6.126) — exported axis helpers reject malformed parameter values.
 *
 * Observed on the 8.6.125 source via probe-axis-params-r176.mjs (pure functions):
 *   recallBoost(-10, { recallBase: NaN | 'abc' }) -> NaN; { recallBase: true } acted as base 1 (0.9048);
 *   { recallScale: NaN } / { recallFloor: NaN | 'abc' } -> NaN; recallBoost(true) treated true as position 1;
 *   recallDisplacement(-10, { recallBase: NaN }) -> NaN; recallDisplacement(true) -> 0;
 *   anchorAfterRecall({pBase:-10,muBase:1000}, 1000, { recallBase: NaN }) -> {pBase:NaN, to:NaN, boost:NaN};
 *   anchorAfterRecall(anchor, NaN) -> { pBase:0, muBase:NaN, from:0, to:0, boost:0 } (silently habitat + NaN anchor);
 *   rescueDepth({ recallBase|recallScale|recallFloor: NaN | 'abc' }) -> -1000000 (loop ran to its bound);
 *   describeAxis({ muPerDay: 'abc' | NaN }) -> "habitat in NaN d ... ~NaN h"; { muPerDay: 0 } treated as 1;
 *   describeAxis({ entranceDepth: NaN | 'abc' }) -> "R NaN μ"; { entranceDepth: -400 } -> negative days;
 *   anchorForCreation(1000, NaN) -> { pBase: NaN }; anchorForCreation(NaN) -> { muBase: NaN }.
 * Now finiteParam / positiveParam in axis.js validate every one of these: a finite number or non-blank numeric string
 * is accepted, everything else uses the shipped default; the clock readers return null rather than an anchor stamped
 * with NaN.
 */
const DEFAULT_BOOST_AT_MINUS_10 = 30 * Math.exp(-10 / 100);

test('recallBoost: non-numeric / non-finite overrides use the defaults, numeric strings are accepted, negatives clamp, booleans are not positions or bases', () => {
  assert.equal(recallBoost(0), 30);
  assert.ok(Math.abs(recallBoost(-10) - DEFAULT_BOOST_AT_MINUS_10) < 1e-12);
  const bad = [NaN, 'abc', true, false, {}, [], '', '   ', Infinity, -Infinity];
  for (const key of ['recallBase', 'recallScale', 'recallFloor']) {
    for (const v of bad) {
      assert.ok(Math.abs(recallBoost(-10, { [key]: v }) - DEFAULT_BOOST_AT_MINUS_10) < 1e-12, `${key}=${JSON.stringify(v)} → default boost`);
    }
  }
  assert.equal(recallBoost(-10, { recallBase: '30' }), recallBoost(-10, { recallBase: 30 }), 'numeric string base accepted');
  assert.equal(recallBoost(-10, { recallScale: '100' }), recallBoost(-10, { recallScale: 100 }));
  assert.equal(recallBoost(-10, { recallFloor: '0.1' }), recallBoost(-10, { recallFloor: 0.1 }));
  assert.equal(recallBoost(-10, { recallBase: -5 }), 0.1, 'negative base clamps to 0 → the floor');
  assert.equal(recallBoost(-10, { recallBase: 0 }), 0.1);
  assert.equal(recallBoost(-10, { recallScale: -5 }), 0.1, 'negative scale clamps to 1e-6 → exp underflows → floor');
  assert.equal(recallBoost(-10, { recallFloor: -5 }), DEFAULT_BOOST_AT_MINUS_10, 'negative floor clamps to 0');
  assert.equal(recallBoost(true), 30, 'true is not a position (it used to count as position 1 → 29.70)');
  assert.equal(recallBoost('abc'), 30);
  assert.ok(recallBoost(-1e6) >= 0.1 - 1e-12, 'floor still holds deep left');
});

test('recallDisplacement: invalid parameters fall back to the same defaults as recallBoost; non-numeric positions count as the habitat (0)', () => {
  assert.equal(recallDisplacement(-10), 10, 'a floor-boosted recall at -10 reaches the habitat: min(10, 27.145)');
  assert.equal(recallDisplacement(-10, { recallBase: NaN }), 10);
  assert.equal(recallDisplacement(-10, { recallScale: NaN }), 10);
  assert.equal(recallDisplacement(-10, { recallFloor: 'abc' }), 10);
  assert.equal(recallDisplacement(-500), 0.20213840997256402, 'at -500 the curve itself decides (min(500, 0.202) = 0.202)');
  assert.equal(recallDisplacement(-5000), 0.1, 'at -5000 only the floor remains');
  assert.equal(recallDisplacement(0), 0);
  assert.equal(recallDisplacement(50), 0);
  assert.equal(recallDisplacement(true), 0, 'true is not position 1; a non-numeric position is the habitat 0 → no displacement');
  assert.equal(recallDisplacement('abc'), 0);
  assert.equal(recallDisplacement(-10, { recallBase: 0 }), 0.1, 'base 0 → floor 0.1, never NaN');
});

test('anchorAfterRecall: invalid recall parameters use defaults (no NaN anchor); an unreadable clock returns null; a missing anchor starts at the habitat', () => {
  const anchor = { pBase: -10, muBase: 1000 };
  const expected = { pBase: 0, muBase: 1000, from: -10, to: 0, boost: 10 };
  assert.deepEqual(anchorAfterRecall(anchor, 1000), expected);
  for (const v of [NaN, 'abc', true, {}, [], Infinity]) {
    assert.deepEqual(anchorAfterRecall(anchor, 1000, { recallBase: v }), expected, `recallBase=${JSON.stringify(v)}`);
    assert.deepEqual(anchorAfterRecall(anchor, 1000, { recallScale: v }), expected, `recallScale=${JSON.stringify(v)}`);
    assert.deepEqual(anchorAfterRecall(anchor, 1000, { recallFloor: v }), expected, `recallFloor=${JSON.stringify(v)}`);
  }
  assert.deepEqual(anchorAfterRecall(anchor, 1000, { recallBase: '30' }), expected, 'numeric string params accepted');
  for (const badClock of [NaN, null, undefined, 'abc', {}, [], true, Infinity, -Infinity]) {
    assert.equal(anchorAfterRecall(anchor, badClock), null, `muNow=${JSON.stringify(badClock)} → null`);
  }
  const viaString = anchorAfterRecall(anchor, '1000');
  assert.deepEqual(viaString, expected, 'numeric string clock evaluates');
  assert.deepEqual(anchorAfterRecall({ pBase: null, muBase: null }, 2000), { pBase: 0, muBase: 2000, from: 0, to: 0, boost: 0 }, 'missing anchor starts at the habitat');
  const deep = anchorAfterRecall({ pBase: -1e6, muBase: 5000 }, 5000);
  assert.ok(deep.to > deep.from && deep.boost >= 0.1 - 1e-12, 'deep left still moves right by the floor');
});

test('rescueDepth: invalid parameters no longer walk to the -1e6 bound; defaults / numeric strings give -23 μ and base 0 gives 0', () => {
  assert.equal(rescueDepth(), -23);
  for (const key of ['recallBase', 'recallScale', 'recallFloor']) {
    for (const v of [NaN, 'abc', true, false, {}, [], Infinity, -Infinity, '', '   ']) {
      assert.equal(rescueDepth({ [key]: v }), -23, `${key}=${JSON.stringify(v)} → default rescue depth`);
    }
  }
  assert.deepEqual(rescueDepth({ recallBase: '30', recallScale: '100', recallFloor: '0.1' }), -23, 'numeric strings accepted');
  assert.equal(rescueDepth({ recallBase: 0 }), 0, 'base 0 means no recall reaches the habitat from the left');
  assert.equal(rescueDepth({ recallFloor: 0 }), -23, 'a zero floor is valid and the boundary is still set by the curve');
});

test('describeAxis: invalid or non-positive entranceDepth / muPerDay use the shipped defaults instead of printing NaN or negative days; valid overrides still format', () => {
  const normal = describeAxis();
  assert.equal(normal, 'R 400 μ (habitat in 13.3 d, forgotten in 26.7 d) · one recall rescues 23 μ (~18.4 h) · parameters rate-derived, NOT measured (docs/AXIS.md §4)');
  for (const v of [NaN, 'abc', 0, -5, true, false, {}, [], Infinity, -Infinity, '']) {
    assert.equal(describeAxis({ muPerDay: v }), normal, `muPerDay=${JSON.stringify(v)} → default text (no NaN, no clamp-to-1)`);
    assert.equal(describeAxis({ entranceDepth: v }), normal, `entranceDepth=${JSON.stringify(v)} → default text (no NaN / negative days)`);
  }
  assert.equal(describeAxis({ recallBase: NaN, recallScale: 'abc', recallFloor: null }), normal, 'bad recall parameters fall back to the defaults through rescueDepth');
  const custom = describeAxis({ entranceDepth: 500, muPerDay: 50 });
  assert.ok(custom.startsWith('R 500 μ (habitat in 10.0 d, forgotten in 20.0 d) · one recall rescues 23 μ (~11.0 h) · '), custom);
  assert.equal(describeAxis({ entranceDepth: '500', muPerDay: '50' }), custom, 'numeric strings accepted for parameters');
});

test('anchorForCreation: an unreadable clock returns null; invalid or non-positive entranceDepth uses the default 400; numeric strings accepted', () => {
  assert.deepEqual(anchorForCreation(1000), { pBase: 400, muBase: 1000 });
  assert.deepEqual(anchorForCreation('1000'), { pBase: 400, muBase: 1000 });
  assert.deepEqual(anchorForCreation(1000, 250), { pBase: 250, muBase: 1000 });
  assert.deepEqual(anchorForCreation(1000, '250'), { pBase: 250, muBase: 1000 });
  for (const badDepth of [NaN, 'abc', 0, -400, true, false, {}, [], Infinity, '']) {
    assert.deepEqual(anchorForCreation(1000, badDepth), { pBase: 400, muBase: 1000 }, `entranceDepth=${JSON.stringify(badDepth)} → default 400`);
  }
  for (const badClock of [NaN, 'abc', null, undefined, true, false, {}, [], Infinity, '']) {
    assert.equal(anchorForCreation(badClock), null, `muNow=${JSON.stringify(badClock)} → null (no anchor stamped with NaN)`);
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BUDGET_DEFAULTS, budgetFor, byteBudgetAt, floorFor } from '../../src/host/budget.js';

/**
 * Round 182 (8.6.132) — every budget parameter is a finite number or a non-blank numeric string.
 *
 * Observed on the 8.6.131 source (probe-budget-r182.mjs, pure functions, no store):
 *   floorFor('episode', { floorByClass: { episode: true } }) -> 1   (a 1-byte floor; Number(true));
 *   floorFor('boundary' | 'procedure', { floorByClass: { [cls]: true } }) -> 1 as well;
 *   floorFor('episode', { floorByClass: { episode: [500] } }) -> 500 (and ['500'] -> 500);
 *   floorFor('episode', { floorByClass: {}, floorBytes: true }) -> 1;
 *   byteBudgetAt(0, { anchorBytes: true }) -> suggested 1 / hard 1 / floor 1   (the whole allowance collapses);
 *   byteBudgetAt(0, { hardRatio: true }) -> hard 861 (ratio 1); decay: true -> 400/533 (decay 1);
 *     entranceDepth: true -> 1846/2461 (anchor position 1);
 *   byteBudgetAt(0, { anchorBytes: [5000] }) -> 1862/2483/400 (an array counted as 5000);
 *   budgetFor({bytes: 300, p: 0, class: 'episode'}, { anchorBytes: true }) -> over 'hard' (300 bytes over a 1-byte allowance).
 * 8.6.131 fixed cfg() for the config path and 8.6.125 fixed budgetFor(bytes) and byteBudgetAt(p); the library's own
 * parameter readers (positive(), floorFor()) still passed raw values through Number(). Now only a finite number or a
 * non-blank numeric string counts; everything else (true, false, arrays, objects, blank strings, NaN, ±Infinity)
 * falls back to the documented default. Valid numbers and numeric strings ('500', ' 500 ', '0x1000') are unchanged.
 */
const BAD = [true, false, [], [500], ['500'], {}, '', '   ', '\t', '500abc', 'NaN', NaN, Infinity, -Infinity];

test('floorFor: bad per-class entries fall back to the generic floor, bad floorBytes to the default; valid numbers and strings still apply', () => {
  for (const cls of ['episode', 'boundary', 'procedure', 'unknown']) {
    for (const raw of BAD) {
      assert.equal(floorFor(cls, { floorByClass: { [cls]: raw } }), BUDGET_DEFAULTS.floorBytes, `floorByClass.${cls}=${JSON.stringify(raw)}`);
    }
    // The per-class defaults 300/400/500 come from the default map when `floorByClass` is omitted; an explicit
    // empty `floorByClass: {}` has no entry for the class and falls through to floorBytes (400).
    assert.equal(floorFor(cls, {}), cls === 'boundary' ? 300 : cls === 'procedure' ? 500 : 400, `${cls} default from the default map`);
    assert.equal(floorFor(cls, { floorByClass: {} }), 400, `explicit empty floorByClass → floorBytes default 400 for ${cls}`);
  }
  // Invalid named entry → the generic floorBytes default (400), or an explicit valid floorBytes when given.
  assert.equal(floorFor('episode', { floorByClass: { episode: true }, floorBytes: 700 }), 700);
  assert.equal(floorFor('episode', { floorByClass: { episode: [500] }, floorBytes: 700 }), 700);
  for (const raw of BAD) {
    assert.equal(floorFor('episode', { floorByClass: {}, floorBytes: raw }), BUDGET_DEFAULTS.floorBytes, `floorBytes=${JSON.stringify(raw)}`);
  }
  // Valid entries are unchanged: numbers, plain numeric strings (with surrounding blanks), hex / exponent strings.
  assert.equal(floorFor('episode', { floorByClass: { episode: 150 } }), 150);
  assert.equal(floorFor('episode', { floorByClass: { episode: '150' } }), 150);
  assert.equal(floorFor('episode', { floorByClass: { episode: ' 150 ' } }), 150);
  assert.equal(floorFor('boundary', { floorByClass: { boundary: '300' } }), 300);
  assert.equal(floorFor('procedure', { floorByClass: { procedure: 0.5 } }), 0.5, 'a positive fraction is still a number');
  assert.equal(floorFor('episode', { floorByClass: {}, floorBytes: 700 }), 700);
  assert.equal(floorFor('episode', { floorByClass: {}, floorBytes: '700' }), 700);
  assert.equal(floorFor('episode', { floorByClass: {}, floorBytes: ' 700 ' }), 700);
  // Zero / negative / missing named entries keep their old fall-through to floorBytes (a floor must be positive).
  assert.equal(floorFor('episode', { floorByClass: { episode: 0 }, floorBytes: 700 }), 700);
  assert.equal(floorFor('episode', { floorByClass: { episode: -5 }, floorBytes: 700 }), 700);
  assert.equal(floorFor('boundary', { floorByClass: { boundary: 0 } }), BUDGET_DEFAULTS.floorBytes, 'non-positive named entry falls back to floorBytes (400), as before');
});

test('byteBudgetAt: a boolean or array in any numeric parameter leaves the baseline curve untouched', () => {
  const baseline = byteBudgetAt(0, {});
  assert.deepEqual(baseline, { suggested: 861, hard: 1148, floor: 400, clamped: null });
  for (const key of ['anchorBytes', 'hardRatio', 'decay', 'entranceDepth']) {
    for (const raw of BAD) {
      assert.deepEqual(byteBudgetAt(0, { [key]: raw }), baseline, `${key}=${JSON.stringify(raw)} must fall back to the default`);
    }
  }
  // A bad named floor no longer collapses the curve either.
  for (const raw of [true, [500], ['500']]) {
    assert.deepEqual(byteBudgetAt(0, { floorByClass: { episode: raw } }), baseline, `floorByClass.episode=${JSON.stringify(raw)}`);
  }
  // Valid numeric strings and numbers behave as before.
  assert.deepEqual(byteBudgetAt(0, { anchorBytes: 5000 }), { suggested: 1862, hard: 2483, floor: 400, clamped: null });
  assert.deepEqual(byteBudgetAt(0, { anchorBytes: '5000' }), byteBudgetAt(0, { anchorBytes: 5000 }));
  assert.deepEqual(byteBudgetAt(0, { anchorBytes: ' 5000 ' }), byteBudgetAt(0, { anchorBytes: 5000 }));
  assert.deepEqual(byteBudgetAt(0, { hardRatio: 2 }), { suggested: 861, hard: 1722, floor: 400, clamped: null });
  assert.deepEqual(byteBudgetAt(0, { hardRatio: '2' }), byteBudgetAt(0, { hardRatio: 2 }));
  assert.deepEqual(byteBudgetAt(0, { decay: 500 }), { suggested: 1052, hard: 1403, floor: 400, clamped: null });
  assert.deepEqual(byteBudgetAt(0, { entranceDepth: 500 }), { suggested: 746, hard: 995, floor: 400, clamped: null });
  assert.deepEqual(byteBudgetAt(400, { entranceDepth: 500 }), { suggested: 1489, hard: 1985, floor: 400, clamped: null });
  assert.deepEqual(byteBudgetAt(0, { anchorBytes: '0x1000' }), { suggested: 1575, hard: 2100, floor: 400, clamped: null }, 'a hex numeric string is still a number');
});

test('budgetFor: malformed floor/anchor parameters no longer flip a 300-byte entry to over-hard; positions and bytes rules from 8.6.125 are unchanged', () => {
  const baseline = { bytes: 300, suggested: 861, hard: 1148, floor: 400, over: 'none' };
  assert.deepEqual(budgetFor({ bytes: 300, p: 0, class: 'episode' }, {}), baseline);
  assert.deepEqual(budgetFor({ bytes: 300, p: 0, class: 'episode' }, { floorByClass: { episode: true } }), baseline);
  assert.deepEqual(budgetFor({ bytes: 300, p: 0, class: 'episode' }, { floorBytes: true }), baseline);
  assert.deepEqual(budgetFor({ bytes: 300, p: 0, class: 'episode' }, { anchorBytes: true }), baseline, 'used to be over hard against a 1-byte allowance');
  assert.deepEqual(budgetFor({ bytes: 300, p: 0, class: 'episode' }, { anchorBytes: [1], hardRatio: true, decay: [1], entranceDepth: {} }), baseline);
  // Valid params still shape the verdict. hardRatio true falls back to the default 4/3 → hard 1148, so 1200 bytes is over hard.
  assert.deepEqual(budgetFor({ bytes: 300, p: 0, class: 'episode' }, { floorByClass: { episode: 150 } }), { bytes: 300, suggested: 690, hard: 920, floor: 150, over: 'none' });
  assert.equal(budgetFor({ bytes: 1200, p: 0 }, { hardRatio: true }).over, 'hard');
  // A valid hardRatio 2 makes hard 1722 (suggested stays 861), so 1200 bytes is over suggested, not over hard.
  assert.deepEqual(budgetFor({ bytes: 1200, p: 0 }, { hardRatio: 2 }), { bytes: 1200, suggested: 861, hard: 1722, floor: 400, over: 'suggested' });
  assert.equal(budgetFor({ bytes: 900, p: 0 }, {}).over, 'suggested');
  assert.deepEqual(budgetFor({ bytes: 300, p: null, class: 'episode' }, {}), { bytes: 300, suggested: 1850, hard: 2467, floor: 400, over: 'none' });
  assert.deepEqual(byteBudgetAt(null, {}), { suggested: 1850, hard: 2467, floor: 400, clamped: 'anchor' });
  assert.deepEqual(byteBudgetAt(-300, {}), { suggested: 400, hard: 533, floor: 400, clamped: 'floor' });
});

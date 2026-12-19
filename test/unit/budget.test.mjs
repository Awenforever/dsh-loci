import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_DEFAULTS, budgetFor, byteBudgetAt, floorFor, utf8Bytes } from '../../src/host/budget.js';

/**
 * The byte budget's shape, pinned by a table.
 *
 * A curve is easy to get subtly wrong — a sign, a clamp, a rounding — and the result still looks plausible on a screen. These
 * assertions are what makes "1850 B at the entrance, a class floor at the fork, never below it" a fact rather than an intention.
 *
 * Empirical prior v0 (2026-12-20): fitted to the 228 live entries observed on 2026-12-19 (max body 1850 B, report decay 349);
 * class floors deliberately raised from the raw fit (150/150/100) to 300/400/500 so compression cannot hollow out a rule or
 * a procedure before compression-use data exists. These are provisional configuration, not calibrated constants.
 */

const PARAMS = { entranceDepth: 400 };

test('the budget starts generous, shrinks with the axis, and stops at the class floor', () => {
  const at = (p, cls) => byteBudgetAt(p, { ...PARAMS, class: cls });

  // The anchor: a new memory gets the most room, and anything right of it is clamped rather than growing without bound.
  for (const cls of ['episode', 'boundary', 'procedure']) {
    assert.equal(at(400, cls).suggested, 1850, `${cls} starts at the anchor`);
    assert.equal(at(900, cls).clamped, 'anchor');
  }

  // The floor is per class: a boundary is a sentence, a procedure carries steps.
  assert.equal(at(-240, 'boundary').suggested, 300);
  assert.equal(at(-240, 'episode').suggested, 400);
  assert.equal(at(-240, 'procedure').suggested, 500);
  assert.equal(at(-5000, 'procedure').clamped, 'floor');

  // In between: strictly between floor and anchor, and unclamped.
  const mid = at(0, 'episode');
  assert.equal(mid.clamped, null);
  assert.ok(mid.suggested > 400 && mid.suggested < 1850, `the habitat sits between floor and anchor (got ${mid.suggested})`);
  // A denser class is allowed more room at the same position.
  assert.ok(at(0, 'procedure').suggested > at(0, 'boundary').suggested, 'a procedure keeps more room than a boundary');
});

test('the curve is monotone: moving left never raises the allowance', () => {
  for (const cls of ['episode', 'boundary', 'procedure']) {
    let previous = byteBudgetAt(400, { ...PARAMS, class: cls }).suggested;
    for (let p = 380; p >= -400; p -= 20) {
      const current = byteBudgetAt(p, { ...PARAMS, class: cls }).suggested;
      assert.ok(current <= previous, `[${cls}] budget rose from p=${p + 20} (${previous}) to p=${p} (${current})`);
      previous = current;
    }
  }
});

test('hard is the same curve multiplied, not a second curve', () => {
  for (const cls of ['episode', 'boundary', 'procedure']) {
    for (const p of [400, 200, 0, -100, -240, -900]) {
      const { suggested, hard } = byteBudgetAt(p, { ...PARAMS, class: cls });
      assert.equal(hard, Math.round(suggested * BUDGET_DEFAULTS.hardRatio), `hard at p=${p} must follow suggested`);
      assert.ok(hard > suggested, 'the hard line sits above the suggestion');
    }
  }
});

test('budgetFor classifies a memory as none, suggested, or hard', () => {
  const atEntrance = byteBudgetAt(400, { ...PARAMS, class: 'episode' });
  assert.equal(budgetFor({ bytes: 1000, p: 400, class: 'episode' }, PARAMS).over, 'none');
  assert.equal(budgetFor({ bytes: atEntrance.suggested + 1, p: 400, class: 'episode' }, PARAMS).over, 'suggested');
  assert.equal(budgetFor({ bytes: atEntrance.hard + 1, p: 400, class: 'episode' }, PARAMS).over, 'hard');
  // At the floor the same byte count is over the line, which is the point: the allowance shrank, the memory did not.
  assert.equal(budgetFor({ bytes: 1000, p: -400, class: 'episode' }, PARAMS).over, 'hard');
  // The class carried by the entry is used when the caller does not name one.
  assert.equal(budgetFor({ bytes: 350, p: -400, class: 'boundary' }, PARAMS).over, 'suggested');
  assert.equal(budgetFor({ bytes: 500, p: -400, class: 'procedure' }, PARAMS).over, 'none');
  // Unknown size is not silently "fine".
  assert.equal(budgetFor({ bytes: null, p: 400 }, PARAMS).bytes, null);
});

test('the anchor position follows entranceDepth, so budget and regions cannot drift apart', () => {
  // The floor is reached at the compressing line, −0.6R: with a 400 μ axis that is −240, with a 200 μ axis it is −120. A budget
  // anchored on a hard-coded 400 would put the fork in the wrong place the moment the axis was recalibrated.
  assert.equal(byteBudgetAt(-240, { entranceDepth: 400, class: 'episode' }).clamped, 'floor');
  assert.equal(byteBudgetAt(-120, { entranceDepth: 200, class: 'episode' }).clamped, 'floor');
  assert.equal(byteBudgetAt(-120, { entranceDepth: 400, class: 'episode' }).clamped, null, 'the same point is not yet at the floor on a longer axis');
});

test('a floor for an unknown class falls back instead of failing', () => {
  assert.equal(floorFor('episode'), 400);
  assert.equal(floorFor('boundary', { floorByClass: {} }), BUDGET_DEFAULTS.floorBytes);
  assert.equal(floorFor(undefined, { floorBytes: 900, floorByClass: {} }), 900);
  // A floor above the anchor is clamped, because an inverted curve is worse than a wrong number.
  const inverted = byteBudgetAt(-900, { ...PARAMS, class: 'episode', floorBytes: 5000, floorByClass: { episode: 5000 } });
  assert.equal(inverted.suggested, 1850);
});

test('bytes are UTF-8, so a CJK memory is measured the way the limit is written', () => {
  assert.equal(utf8Bytes('abc'), 3);
  assert.equal(utf8Bytes('中'), 3);
  assert.equal(utf8Bytes('中a'), 4);
  assert.equal(utf8Bytes(''), 0);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUDGET_DEFAULTS, budgetFor, byteBudgetAt, utf8Bytes } from '../../src/host/budget.js';

/**
 * The byte budget's shape, pinned by a table.
 *
 * A curve is easy to get subtly wrong — a sign, a clamp, a rounding — and the result still looks plausible on a screen. These
 * assertions are what makes "1500 B at the entrance, 420 B at the fork, never below it" a fact rather than an intention.
 */

const PARAMS = { entranceDepth: 400 };

test('the budget starts generous, shrinks with the axis, and stops at the floor', () => {
  const at = (p) => byteBudgetAt(p, PARAMS);

  // The anchor: a new memory gets the most room, and anything right of it is clamped rather than growing without bound.
  assert.equal(at(400).suggested, 1500);
  assert.equal(at(900).suggested, 1500);
  assert.equal(at(900).clamped, 'anchor');

  // The floor: past the compressing line the answer is the floor, not zero and not negative.
  assert.equal(at(-240).suggested, 420);
  assert.equal(at(-5000).suggested, 420);
  assert.equal(at(-5000).clamped, 'floor');

  // In between: strictly between the two, and shrinking leftwards.
  const mid = at(0).suggested;
  assert.ok(mid > 420 && mid < 1500, `the habitat sits between the anchor and the floor (got ${mid})`);
  assert.equal(at(200).clamped, null, 'the decaying part is not clamped');
});

test('the curve is monotone: moving left never raises the allowance', () => {
  let previous = byteBudgetAt(400, PARAMS).suggested;
  for (let p = 380; p >= -400; p -= 20) {
    const current = byteBudgetAt(p, PARAMS).suggested;
    assert.ok(current <= previous, `budget rose from p=${p + 20} (${previous}) to p=${p} (${current})`);
    previous = current;
  }
});

test('hard is the same curve multiplied, not a second curve', () => {
  for (const p of [400, 200, 0, -100, -240, -900]) {
    const { suggested, hard } = byteBudgetAt(p, PARAMS);
    assert.equal(hard, Math.round(suggested * BUDGET_DEFAULTS.hardRatio), `hard at p=${p} must follow suggested`);
    assert.ok(hard > suggested, 'the hard line sits above the suggestion');
  }
});

test('budgetFor classifies a memory as none, suggested, or hard', () => {
  const atEntrance = byteBudgetAt(400, PARAMS);
  assert.equal(budgetFor({ bytes: 1000, p: 400 }, PARAMS).over, 'none');
  assert.equal(budgetFor({ bytes: atEntrance.suggested + 1, p: 400 }, PARAMS).over, 'suggested');
  assert.equal(budgetFor({ bytes: atEntrance.hard + 1, p: 400 }, PARAMS).over, 'hard');
  // At the floor the same byte count is over the line, which is the point: the allowance shrank, the memory did not.
  assert.equal(budgetFor({ bytes: 1000, p: -400 }, PARAMS).over, 'hard');
  // Unknown size is not silently "fine": it is null, and can only be 'none' because there is nothing to compare.
  assert.equal(budgetFor({ bytes: null, p: 400 }, PARAMS).bytes, null);
});

test('the anchor position follows entranceDepth, so budget and regions cannot drift apart', () => {
  // The floor is reached at the compressing line, −0.6R: with a 400 μ axis that is −240, with a 200 μ axis it is −120. A budget
  // anchored on a hard-coded 400 would put the fork in the wrong place the moment the axis was recalibrated.
  assert.equal(byteBudgetAt(-240, { entranceDepth: 400 }).clamped, 'floor');
  assert.equal(byteBudgetAt(-120, { entranceDepth: 200 }).clamped, 'floor');
  assert.equal(byteBudgetAt(-120, { entranceDepth: 400 }).clamped, null, 'the same point is not yet at the floor on a longer axis');
  assert.ok(
    byteBudgetAt(-120, { entranceDepth: 400 }).suggested > byteBudgetAt(-240, { entranceDepth: 400 }).suggested,
    'the longer axis still has room at −120',
  );
});

test('bytes are UTF-8, so a CJK memory is measured the way the limit is written', () => {
  assert.equal(utf8Bytes('abc'), 3);
  assert.equal(utf8Bytes('中'), 3);
  assert.equal(utf8Bytes('中a'), 4);
  assert.equal(utf8Bytes(''), 0);
});

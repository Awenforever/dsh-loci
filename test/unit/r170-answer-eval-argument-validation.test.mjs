import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';

/**
 * Round 170 (8.6.121) — host tool `loci_answer_eval` (opt-in answerEval: true) validates its two arguments before
 * touching the model route or seeding the fixture:
 *   questions: integer 1..5 (default 2; numeric strings kept per the host tools' int() convention; booleans / arrays /
 *              objects / fractions / out-of-range refused). Before: 0 and -1 ran 1 question, 2.5 ran 2, '5' / 'abc' /
 *              '' / true ran the default 2, 9 ran all 5 fixture questions — silently.
 *   dryRun: boolean (default false). Before: `args?.dryRun === true` meant 'true' or 1 became false and the tool
 *           actually called the model (baseline probe: 4 model calls for questions: 1 with dryRun 'true' or 1).
 * Observed by probe-answereval-r170.mjs on the 8.6.120 source with a temp store and a stub model route.
 */
function setup(t, { withModel = true } = {}) {
  const opened = openTestStore(t);
  let calls = 0;
  const complete = async () => { calls += 1; return 'stub answer'; };
  const config = (key) => ({ answerEval: true }[key]);
  const tool = createTools({ store: opened.store, config, log: undefined, modelComplete: withModel ? () => complete : () => undefined }).find((x) => x.name === 'loci_answer_eval');
  assert.ok(tool, 'loci_answer_eval is registered with answerEval: true');
  const exec = { agent: { session: { id: 'r170-session', header: { cwd: opened.home } } } };
  const fixtureRows = () => opened.store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE scope_key = 'session:answer-eval'").get().n;
  return { ...opened, tool, exec, calls: () => calls, fixtureRows };
}

test('loci_answer_eval refuses invalid questions and dryRun shapes before any seeding or model call, naming the exact problem', async (t) => {
  const h = setup(t);
  {
    // Invalid questions: rejected, nothing seeded, no model calls
    const cases = [
      [{ questions: 0, dryRun: true }, 'questions must be >= 1'],
      [{ questions: -1, dryRun: true }, 'questions must be >= 1'],
      [{ questions: 6, dryRun: true }, 'questions must be <= 5'],
      [{ questions: 9, dryRun: true }, 'questions must be <= 5'],
      [{ questions: 2.5, dryRun: true }, 'questions must be an integer'],
      [{ questions: '2.5', dryRun: true }, 'questions must be an integer'],
      [{ questions: 'abc', dryRun: true }, 'questions must be an integer'],
      [{ questions: '', dryRun: true }, 'questions must be >= 1'],
      [{ questions: '   ', dryRun: true }, 'questions must be >= 1'],
      [{ questions: true, dryRun: true }, 'questions must be an integer'],
      [{ questions: false, dryRun: true }, 'questions must be an integer'],
      [{ questions: {}, dryRun: true }, 'questions must be an integer'],
      [{ questions: [], dryRun: true }, 'questions must be an integer'],
      // Invalid dryRun: rejected, not treated as false (which used to call the model)
      [{ questions: 1, dryRun: 'true' }, 'dryRun must be a boolean'],
      [{ questions: 1, dryRun: 1 }, 'dryRun must be a boolean'],
      [{ questions: 1, dryRun: 0 }, 'dryRun must be a boolean'],
      [{ questions: 1, dryRun: 'yes' }, 'dryRun must be a boolean'],
      [{ questions: 1, dryRun: {} }, 'dryRun must be a boolean'],
      [{ questions: 1, dryRun: [] }, 'dryRun must be a boolean'],
    ];
    for (const [args, expected] of cases) {
      await assert.rejects(async () => h.tool.execute(args, h.exec), (err) => { assert.equal(err.message, expected, JSON.stringify(args)); return true; });
      assert.equal(h.calls(), 0, `no model call for refused args ${JSON.stringify(args)}`);
      assert.equal(h.fixtureRows(), 0, `nothing seeded for refused args ${JSON.stringify(args)}`);
    }
  }
});

test('loci_answer_eval validates before the model-route check; valid dry runs and real runs keep their contracted counts', async (t) => {
  // No model route: invalid args still surface the argument error first
  const noModel = setup(t, { withModel: false });
  await assert.rejects(async () => noModel.tool.execute({ questions: 0, dryRun: true }, noModel.exec), /questions must be >= 1/);
  await assert.rejects(async () => noModel.tool.execute({ questions: 1, dryRun: 'true' }, noModel.exec), /dryRun must be a boolean/);
  assert.deepEqual(await noModel.tool.execute({ dryRun: true }, noModel.exec), { error: 'no model route available' }, 'valid args with no model route return the existing error');
  const h = setup(t);
  {
    assert.ok(h.tool.parameters.properties.questions.description.includes('Must be a whole number from 1 to 5 (a numeric string is still accepted); fractions, booleans, arrays, objects, non-numeric or blank strings and out-of-range values are tool errors.'), 'questions description states the rule');
    assert.ok(h.tool.parameters.properties.dryRun.description.includes('Must be a boolean (default false); any other type is a tool error.'), 'dryRun description states the rule');
    assert.equal(h.tool.parameters.properties.questions.type, 'number');
    assert.equal(h.tool.parameters.properties.dryRun.type, 'boolean');
    assert.equal(h.tool.parameters.additionalProperties, false);
    const def = await h.tool.execute({ dryRun: true }, h.exec);
    assert.equal(def.dryRun, true); assert.equal(def.questions, 2); assert.equal(def.seeded.length, 2);
    assert.equal(h.calls(), 0, 'dryRun true never calls the model');
    const one = await h.tool.execute({ questions: 1, dryRun: true }, h.exec);
    assert.equal(one.dryRun, true); assert.equal(one.questions, 1); assert.equal(one.seeded.length, 1);
    const five = await h.tool.execute({ questions: 5, dryRun: true }, h.exec);
    assert.equal(five.questions, 5); assert.equal(five.seeded.length, 5);
    const fiveStr = await h.tool.execute({ questions: '5', dryRun: true }, h.exec);
    assert.equal(fiveStr.questions, 5, 'numeric strings are accepted by int() (host-tool convention)');
    assert.equal(h.calls(), 0, 'all dry runs made zero model calls');
    // Real run with stub model: one question -> 2 controls + that question twice = 4 calls; dryRun is not set
    const real = await h.tool.execute({ questions: 1 }, h.exec);
    assert.equal(real.dryRun, undefined);
    assert.equal(real.questions, 1);
    assert.equal(h.calls(), 4, 'one question runs the two controls plus the question twice');
    // dryRun: false explicitly still runs (boolean false is valid), questions: null means default 2
    const before = h.calls();
    const real2 = await h.tool.execute({ questions: 1, dryRun: false }, h.exec);
    assert.equal(real2.questions, 1);
    assert.equal(h.calls() - before, 4);
  }
});

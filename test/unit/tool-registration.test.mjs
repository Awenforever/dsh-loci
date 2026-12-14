import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTools } from '../../src/host/tools/tools.js';

/**
 * R18: the answer-quality measurement must be reachable at all.
 *
 * `loci_answer_eval` is the only place the product claim — memory makes an answer
 * better, and here is what it costs — can be measured, because it needs the Host's
 * model route and no child process can see that. It was defined and then never
 * registered, so the claim stayed unmeasurable; the config switch exists so it can be
 * turned on for one session without charging every turn for its schema.
 */

/** The deps `createTools` actually touches at construction time. */
function deps(config) {
  return { store: {}, config, log: undefined, capture: undefined, sessionTitle: undefined, afterWrite: undefined };
}

test('the default tool list is the five a working session needs', () => {
  const names = createTools(deps({})).map((tool) => tool.name);
  assert.deepEqual(names, ['loci_recall', 'loci_record', 'loci_get', 'loci_revise', 'loci_graduate']);
});

test('answerEval:true registers the measurement tool, and only then', () => {
  const names = createTools(deps({ answerEval: true })).map((tool) => tool.name);
  assert.ok(names.includes('loci_answer_eval'), 'the measurement tool must be registerable');
  assert.equal(names.length, 6);
});

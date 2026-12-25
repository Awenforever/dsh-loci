import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';

/**
 * Round 171 (8.6.122) — host tools' shared int() helper accepts a number or a numeric string only.
 *
 * Observed on the 8.6.121 source via probe-int-r171.mjs (throwaway store):
 *   loci_recall { query, limit: true }  -> ok (Number(true) === 1 hit)
 *   loci_recall { query, limit: [2] }   -> ok (2 hits), limit: [5] -> ok (5 hits)
 *   loci_get { id, revision: true }     -> ok, returned revision 1
 *   loci_get { id, revision: [1] }      -> ok, returned revision 1
 *   loci_get { id, revision: '' }       -> "revision must be >= 1" (blank string became 0; unchanged)
 * Now int() refuses booleans / arrays / objects with "<key> must be an integer" for every host tool, while numeric
 * strings ('2', ' 2 ') stay accepted and blank strings keep their existing ">= 1" outcome under a positive minimum.
 */
function setup(t) {
  const opened = openTestStore(t);
  const fields = { ...workspaceFields(opened.scopes), trustSource: 'tool', status: 'active' };
  const ids = [];
  for (let i = 0; i < 4; i += 1) {
    ids.push(opened.store.write({ ...fields, class: 'episode', title: `r171 note ${i}`, body: `r171 marker body ${i}`, situation: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: { quote: `r171 q${i}` } }).entry.id);
  }
  let calls = 0;
  const complete = async () => { calls += 1; return 'stub answer'; };
  const config = (key) => ({ answerEval: true }[key]);
  const tools = createTools({ store: opened.store, config, log: undefined, modelComplete: () => complete });
  const by = Object.fromEntries(tools.map((x) => [x.name, x]));
  const exec = { agent: { session: { id: 'r171-session', header: { cwd: opened.home } } } };
  return { ...opened, ids, by, exec, calls: () => calls };
}
const run = async (tool, args, exec) => { try { return { ok: true, value: await tool.execute(args, exec) }; } catch (e) { return { ok: false, error: String(e?.message ?? e) }; } };

test('loci_recall limit refuses booleans / arrays / objects with "limit must be an integer" (previously true -> 1 hit, [2] -> 2, [5] -> 5) while numeric strings and valid numbers keep working', async (t) => {
  const h = setup(t);
  for (const bad of [true, false, [2], [5], [0], {}, { n: 2 }, ['2']]) {
    const r = await run(h.by.loci_recall, { query: 'r171', limit: bad }, h.exec);
    assert.equal(r.ok, false, `limit ${JSON.stringify(bad)} must be refused`);
    assert.equal(r.error, 'limit must be an integer', `limit ${JSON.stringify(bad)}`);
  }
  // numeric strings and numbers unchanged
  for (const [v, n] of [[2, 2], ['2', 2], [' 2 ', 2], [4, 4]]) {
    const r = await run(h.by.loci_recall, { query: 'r171', limit: v }, h.exec);
    assert.equal(r.ok, true, `limit ${JSON.stringify(v)} accepted: ${r.error ?? ''}`);
    assert.equal(r.value.returned, n, `limit ${JSON.stringify(v)} returns ${n} hits`);
  }
  // range messages unchanged
  assert.equal((await run(h.by.loci_recall, { query: 'r171', limit: 0 }, h.exec)).error, 'limit must be >= 1');
  assert.equal((await run(h.by.loci_recall, { query: 'r171', limit: '' }, h.exec)).error, 'limit must be >= 1');
  assert.equal((await run(h.by.loci_recall, { query: 'r171', limit: 21 }, h.exec)).error, 'limit must be <= 20');
  assert.equal((await run(h.by.loci_recall, { query: 'r171', limit: 2.5 }, h.exec)).error, 'limit must be an integer');
  assert.equal((await run(h.by.loci_recall, { query: 'r171', limit: 'abc' }, h.exec)).error, 'limit must be an integer');
  // default: no limit -> fallback 5 (4 entries here)
  const def = await run(h.by.loci_recall, { query: 'r171' }, h.exec);
  assert.equal(def.ok, true); assert.equal(def.value.returned, 4);
});

test('loci_get revision refuses booleans / arrays / objects with "revision must be an integer" (previously true -> revision 1, [1] -> revision 1) while 1 / "1" / null stay accepted', async (t) => {
  const h = setup(t);
  const id = h.ids[0];
  for (const bad of [true, false, [1], [2], {}, ['1']]) {
    const r = await run(h.by.loci_get, { id, revision: bad }, h.exec);
    assert.equal(r.ok, false, `revision ${JSON.stringify(bad)} must be refused`);
    assert.equal(r.error, 'revision must be an integer', `revision ${JSON.stringify(bad)}`);
  }
  for (const v of [1, '1', ' 1 ', null, undefined]) {
    const r = await run(h.by.loci_get, { id, revision: v }, h.exec);
    assert.equal(r.ok, true, `revision ${JSON.stringify(v)} accepted: ${r.error ?? ''}`);
    assert.equal(r.value.entry.id, id);
    assert.equal(r.value.entry.revision, 1);
  }
  assert.equal((await run(h.by.loci_get, { id, revision: 0 }, h.exec)).error, 'revision must be >= 1');
  assert.equal((await run(h.by.loci_get, { id, revision: '' }, h.exec)).error, 'revision must be >= 1');
  assert.equal((await run(h.by.loci_get, { id, revision: 1.5 }, h.exec)).error, 'revision must be an integer');
});

test('loci_answer_eval questions still refuses booleans / arrays / objects through the shared int() (no tool-local guard anymore), with 0 model calls and 0 seeded rows', async (t) => {
  const h = setup(t);
  for (const bad of [true, false, {}, [], 0, -1, 2.5, 6, 'abc']) {
    const r = await run(h.by.loci_answer_eval, { questions: bad, dryRun: true }, h.exec);
    assert.equal(r.ok, false, `questions ${JSON.stringify(bad)} refused`);
    const expected = bad === 0 || bad === -1 ? 'questions must be >= 1' : bad === 6 ? 'questions must be <= 5' : 'questions must be an integer';
    assert.equal(r.error, expected, `questions ${JSON.stringify(bad)}`);
  }
  assert.equal(h.calls(), 0, 'no model calls for refused questions');
  assert.equal(h.store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE scope_key = 'session:answer-eval'").get().n, 0, 'nothing seeded for refused questions');
  const okDry = await run(h.by.loci_answer_eval, { questions: '5', dryRun: true }, h.exec);
  assert.equal(okDry.ok, true, okDry.error ?? '');
  assert.equal(okDry.value.questions, 5);
  assert.equal(h.calls(), 0, 'dry run made no model calls');
});

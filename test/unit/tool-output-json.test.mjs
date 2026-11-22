import assert from 'node:assert/strict';
import { test } from 'node:test';

/**
 * Every tool result must survive a JSON round trip unchanged.
 *
 * A key whose value is `undefined` lives in the object and vanishes through JSON, so `JSON.stringify` cannot detect it — the
 * strings match while the object does not. The Host checks the round trip and refuses the result outright.
 *
 * This shipped: `loci_recall` returned `{ ..., reconcile: undefined }` on any query that matched nothing, and the model saw
 * "tool loci_recall returned invalid output: value is not lossless JSON" instead of "nothing matched". No test noticed, because
 * every test called `execute` directly and inspected fields — none asked whether the value could leave the process.
 */
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, fakeExec } from '../../test/helpers.mjs';

/** Deep strictness: compare the value with itself after a JSON round trip. */
function assertLossless(value, label) {
  const text = JSON.stringify(value);
  assert.notEqual(text, undefined, `${label} produced a value JSON cannot represent`);
  assert.deepEqual(JSON.parse(text), value, `${label} is not lossless JSON`);
}

function toolsFor(store) {
  return Object.fromEntries(
    createTools({ store, config: (k) => DEFAULTS[k], log: undefined, hostVersion: 'x' }).map((t) => [t.name, t]),
  );
}

const episode = {
  class: 'episode',
  title: '发布窗口固定在周四凌晨两点',
  body: '发布窗口固定在周四凌晨两点到四点',
  situation: '讨论上线时间',
  attempt: '查了日历',
  outcome: '定在周四',
  next: '提前拒绝周五发布',
  evidence: '发布窗口固定在周四凌晨两点到四点',
};

test('a recall that matches nothing is still lossless JSON', async () => {
  const p = openTestStore({ after() {}, before() {} });
  const tools = toolsFor(p.store);
  const context = fakeExec('session-test', p.home);

  // The exact shape that broke: an empty result, where the reconcile hint is absent.
  const empty = await tools.loci_recall.execute({ query: '绝对不存在的词', limit: 5 }, context);
  assert.equal(empty.total, 0);
  assertLossless(empty, 'empty recall');
  p.store.close();
});

test('a recall that matches something is lossless JSON', async () => {
  const p = openTestStore({ after() {}, before() {} });
  const tools = toolsFor(p.store);
  const context = fakeExec('session-test', p.home);
  await tools.loci_record.execute(episode, context);

  const found = await tools.loci_recall.execute({ query: '发布窗口', limit: 5 }, context);
  assert.ok(found.total >= 1);
  assertLossless(found, 'populated recall');
  p.store.close();
});

test('every tool result is lossless JSON', async () => {
  const p = openTestStore({ after() {}, before() {} });
  const tools = toolsFor(p.store);
  const context = fakeExec('session-test', p.home);

  const recorded = await tools.loci_record.execute(episode, context);
  assertLossless(recorded, 'loci_record');

  const id = recorded.entry.id;
  assertLossless(await tools.loci_get.execute({ id }, context), 'loci_get');
  assertLossless(await tools.loci_revise.execute({ id, action: 'keep', reason: 'still true' }, context), 'loci_revise');
  assertLossless(await tools.loci_graduate.execute({ id, text: 'a rule', why: 'it keeps recurring' }, context), 'loci_graduate');

  // Failures matter too: a thrown error is fine, a malformed value is not.
  for (const [name, args] of [
    ['loci_recall', { query: '不存在', limit: 5 }],
    ['loci_get', { id: 'm_does_not_exist' }],
  ]) {
    try {
      const value = await tools[name].execute(args, context);
      assertLossless(value, `${name} (edge case)`);
    } catch {
      // A rejection is a valid contract; nothing to round-trip.
    }
  }
  p.store.close();
});

test('recall reports what matched, what it showed, and that it was truncated', async () => {
  // The failure this prevents: `total` used to be the count *after* the per-group slice, so it always equalled the visible rows and
  // a model could not tell "nothing is remembered" from "the window filled up". Two memories, one per group, with limit 1 means
  // three entries matched and one was shown — the numbers have to disagree, and the text has to say so.
  const p = openTestStore({ after() {}, before() {} });
  const tools = toolsFor(p.store);
  const context = fakeExec('session-test', p.home);

  const shared = { evidence: '发布窗口固定在周四凌晨两点到四点', title: '发布窗口固定在周四凌晨两点' };
  await tools.loci_record.execute({ ...episode, ...shared }, context);
  // A second episode matching the same word: `limit` is per group, so truncation only shows up inside one class.
  await tools.loci_record.execute(
    {
      ...episode,
      title: '发布前必须演练回滚',
      body: '发布前必须演练回滚，否则不做发布',
      evidence: '发布前必须演练回滚，否则不做发布',
    },
    context,
  );

  const page = await tools.loci_recall.execute({ query: '发布', limit: 1 }, context);
  assert.ok(page.total >= 2, `expected at least two matches, got ${page.total}`);
  assert.equal(page.returned, 1, 'the per-group slice keeps one entry');
  assert.equal(page.hasMore, true, 'more matched than were shown');
  assert.equal(page.partial, true, 'a bounded window is explicitly partial');
  assert.equal(page.cursor, null, 'recall does not paginate, and says so');

  const text = page.__rendered ?? tools.loci_recall.output.render({}, page)[0].text;
  assert.match(text, /matched,/, 'the head names how many matched');
  assert.match(text, /shown/, 'the head names how many are shown');
  assert.match(text, /does not paginate/, 'the footer explains how to see more');

  p.store.close();
});

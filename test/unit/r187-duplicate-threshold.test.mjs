import assert from 'node:assert/strict';
import { test } from 'node:test';
import { findDuplicateGroups, SIMILARITY_THRESHOLD } from '../../src/host/store/duplicates.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 187 (8.6.137) — findDuplicateGroups({ threshold }).
 *
 * Observed on the 8.6.136 source (probe-duplicates-r187.mjs, throwaway store with a near-duplicate pair scoring
 * 0.75 and unrelated entries): `const threshold = Number.isFinite(options.threshold) ? options.threshold :
 * SIMILARITY_THRESHOLD;` — every numeric string was ignored: threshold '0.99' reported the pair (groups 1, sims
 * [0.75]) exactly like the default 0.62, while the number 0.99 gave 0 groups; '0.5' and ' 0.5 ' were ignored as
 * well. Out-of-range numbers were used as given: -0.5 acted like 0, 2 / 10 reported nothing. Booleans, arrays,
 * objects, blank strings, NaN and ±Infinity already gave the default.
 * Now threshold is read with the shared numericInput() (8.6.136): a finite number or a non-blank numeric string is
 * clamped to [0, 1] (a similarity lives in [0, 1]); everything else — including non-finite values and
 * 'Infinity' — uses SIMILARITY_THRESHOLD. In-range numbers behave exactly as before.
 */
const FIELDS = (h) => ({ ...workspaceFields(h.scopes), class: 'episode', trustSource: 'user', status: 'active' });

async function nearPairStore(t) {
  const h = openTestStore(t);
  const f = FIELDS(h);
  h.store.write({ ...f, title: '删除前必须做路径断言', body: '任何删除动作之前先校验绝对路径。' });
  h.store.write({ ...f, title: '删除前先做路径断言', body: '删除动作之前先校验绝对路径与白名单。' });
  h.store.write({ ...f, title: '发布顺序', body: 'staging → canary → 全量。' });
  h.store.write({ ...f, title: '回滚窗口 30 分钟', body: '超过必须人工决策。' });
  return h;
}

test('findDuplicateGroups: numeric-string thresholds work like numbers; malformed and non-finite thresholds use the default', async (t) => {
  const h = await nearPairStore(t);
  const run = (threshold) => findDuplicateGroups(h.store, { threshold, limit: 20 });
  const def = run(undefined);
  assert.equal(SIMILARITY_THRESHOLD, 0.62);
  assert.equal(def.scanned, 4);
  assert.equal(def.groups.length, 1, 'the near pair (0.75) is reported at the default');
  assert.equal(def.groups[0].similarity, 0.75);
  assert.equal(run(null).groups.length, 1);
  // In-range numbers: unchanged.
  for (const [thr, n] of [[0.62, 1], [0.5, 1], [0.75, 1], [0.76, 0], [0.9, 0], [0.99, 0], [1, 0], [0, 1]]) {
    assert.equal(run(thr).groups.length, n, `number threshold ${thr} -> ${n} group(s)`);
  }
  // Numeric strings now count: '0.99' no longer falls back to 0.62.
  for (const [thr, expected] of [['0.5', 0.5], [' 0.5 ', 0.5], ['0.99', 0.99], ['0.62', 0.62], ['0.76', 0.76], ['1', 1], ['0', 0], [' 0 ', 0]]) {
    assert.deepEqual(run(thr).groups, run(expected).groups, `string threshold ${JSON.stringify(thr)} equals number ${expected}`);
  }
  assert.equal(run('0.99').groups.length, 0, "threshold '0.99' reports no pair (was 1 at the default 0.62)");
  assert.equal(run('0.5').groups.length, 1);
  // Malformed / non-finite -> default 0.62.
  for (const thr of ['abc', 'NaN', '', '   ', '\t', true, false, [], [0.5], {}, NaN, Infinity, -Infinity, 'Infinity', 5n]) {
    assert.deepEqual(run(thr).groups, def.groups, `threshold ${String(typeof thr === 'object' ? JSON.stringify(thr) : thr)} uses the default`);
  }
});

test('findDuplicateGroups: numeric thresholds are clamped to [0, 1] — 2 / "2" act as 1 (exact-similarity pairs only), -1 / "-1" as 0', async (t) => {
  // The exact same title+body would normally be merged by the write-time content hash unless force:true — pass
  // force:true on the second write so an exact-1 pair exists for the clamp to act on.
  const h = openTestStore(t);
  const f = FIELDS(h);
  h.store.write({ ...f, title: '删除前必须做路径断言', body: '任何删除动作之前先校验绝对路径。' });
  h.store.write({ ...f, title: '删除前必须做路径断言', body: '任何删除动作之前先校验绝对路径。', force: true });
  h.store.write({ ...f, title: '删除前先做路径断言', body: '删除动作之前先校验绝对路径与白名单。' });
  h.store.write({ ...f, title: '发布顺序', body: 'staging → canary → 全量。' });
  const run = (threshold) => findDuplicateGroups(h.store, { threshold, limit: 50 });
  const base = run(undefined);
  assert.equal(base.scanned, 4, 'four rows persisted with dedupe disabled');
  const atOne = run(1);
  assert.equal(atOne.groups.length, 1, 'threshold 1 keeps only the exact-similarity pair');
  assert.equal(atOne.groups[0].similarity, 1);
  assert.deepEqual(run(2).groups, atOne.groups, 'numeric 2 is clamped to 1');
  assert.deepEqual(run(10).groups, atOne.groups, 'numeric 10 is clamped to 1');
  assert.deepEqual(run('2').groups, atOne.groups, "string '2' is clamped to 1");
  assert.deepEqual(run(' 2 ').groups, atOne.groups, "string ' 2 ' is clamped to 1");
  assert.deepEqual(run('1.5').groups, atOne.groups, "string '1.5' is clamped to 1");
  assert.deepEqual(run(0.999).groups, atOne.groups, 'in-range 0.999 also keeps only the exact-1 pair');
  const atZero = run(0);
  assert.ok(atZero.groups.length >= 1);
  assert.deepEqual(run(-1).groups, atZero.groups, 'numeric -1 is clamped to 0');
  assert.deepEqual(run(-0.5).groups, atZero.groups, 'numeric -0.5 is clamped to 0');
  assert.deepEqual(run('-1').groups, atZero.groups, "string '-1' is clamped to 0");
  assert.deepEqual(run('-0.5').groups, atZero.groups, "string '-0.5' is clamped to 0");
  // The exact pair is still reported under 0 and under the default.
  assert.ok(base.groups.some((g) => g.similarity === 1), 'default threshold reports the exact-1 pair too');
  assert.ok(base.groups.some((g) => g.similarity === 0.75), 'default threshold still reports the near 0.75 pair');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildActivity } from '../../src/host/store/activity.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 185 (8.6.135) — the activity feed's `since` and event timestamps.
 *
 * Observed on the 8.6.134 source (probe-activity-r185.mjs, throwaway store in a mkdtemp home):
 *   const since = Number.isFinite(options.since) ? options.since : 0;   — a numeric string was ignored:
 *     since: Date.now()+60000 (number) -> items 0;  since: String(Date.now()+60000) -> items 1 (the whole feed);
 *   the item loop filtered with `if (Number(event.ts) < since) continue;` — a feed event with ts 'garbage' gave
 *     NaN < since (false) and appeared in items with ts 0 even under since: 2000 / 4000, while summarize() already
 *     skipped non-finite timestamps (digest.total 1 / 0). Feed and digest disagreed about the same synthetic window.
 * 8.6.131–8.6.134 tightened cfg(), budget parameters, the mu clock and search(). Now the last numeric option with a
 * raw coercion: `since` takes a finite number or a non-blank numeric string (epoch ms); anything else means "no lower
 * bound" (0). Malformed event timestamps are skipped from items exactly as summarize() skips them. summarize() itself
 * is unchanged and the numeric since path behaves as before.
 */
const FEED = [
  { event: 'write', id: null, ts: 1000, bytes: 10 },
  { event: 'write', id: null, ts: 'garbage', bytes: 11 },
  { event: 'write', id: null, ts: 3000, bytes: 12 },
  { event: 'maintenance', ts: 5000 },
];
const withSyntheticTail = (store, fn) => {
  const realTail = store.auditTail.bind(store);
  store.auditTail = () => FEED;
  try {
    return fn();
  } finally {
    store.auditTail = realTail;
  }
};

test('buildActivity: a numeric-string since behaves like the number; non-numeric shapes mean no lower bound', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = { ...workspaceFields(scopes), trustSource: 'user', class: 'episode', status: 'active' };
  for (let i = 0; i < 3; i += 1) store.write({ ...fields, title: `r185 activity ${i}`, body: `r185 body ${i}.` });
  const all = buildActivity(store, { limit: 50 });
  assert.ok(all.items.length >= 3, `expected at least 3 feed items, got ${all.items.length}`);
  assert.ok(all.digest.total >= 3);

  const future = Date.now() + 60_000;
  assert.equal(buildActivity(store, { limit: 50, since: future }).items.length, 0, 'numeric future since yields nothing');
  assert.equal(buildActivity(store, { limit: 50, since: String(future) }).items.length, 0, 'numeric-string future since filters too (was ignored: whole feed)');
  assert.equal(buildActivity(store, { limit: 50, since: ` ${future} ` }).items.length, 0, 'surrounding blanks are tolerated');
  assert.equal(buildActivity(store, { limit: 50, since: String(future) }).digest.total, 0);
  assert.equal(buildActivity(store, { limit: 50, since: future }).digest.total, 0);

  // Zero / numeric-string zero / negative still mean "everything from that instant on" and match the default feed.
  for (const since of [0, '0', -5, '-5', undefined, null, NaN, 'abc', 'NaN', '   ', '', true, false, [], [future], {}, Infinity, -Infinity]) {
    const r = buildActivity(store, { limit: 50, since });
    assert.equal(r.items.length, all.items.length, `since ${JSON.stringify(since)} means no lower bound`);
    assert.equal(r.digest.total, all.digest.total, `since ${JSON.stringify(since)} digest unchanged`);
    assert.deepEqual(r.items.map((i) => i.ts), all.items.map((i) => i.ts));
  }
});

test('buildActivity: a feed event with an unusable timestamp is skipped from items just as summarize() skips it from the digest', (t) => {
  const { store } = openTestStore(t);
  withSyntheticTail(store, () => {
    const plain = buildActivity(store, { limit: 20 });
    assert.deepEqual(plain.items.map((i) => i.ts), [3000, 1000], 'the ts "garbage" line never appears (used to appear with ts 0)');
    assert.equal(plain.digest.total, 2);

    const withMaint = buildActivity(store, { limit: 20, includeMaintenance: true });
    assert.deepEqual(withMaint.items.map((i) => i.ts), [5000, 3000, 1000]);
    assert.equal(withMaint.digest.total, 2);

    const sinceNum = buildActivity(store, { limit: 20, since: 2000 });
    assert.deepEqual(sinceNum.items.map((i) => i.ts), [3000]);
    assert.equal(sinceNum.digest.total, 1);
    const sinceStr = buildActivity(store, { limit: 20, since: '2000' });
    assert.deepEqual(sinceStr.items.map((i) => i.ts), [3000], 'numeric-string since now filters exactly like the number');
    assert.deepEqual(buildActivity(store, { limit: 20, since: ' 2000 ' }).items.map((i) => i.ts), [3000]);
    assert.equal(sinceStr.digest.total, 1);

    const late = buildActivity(store, { limit: 20, since: 4000, includeMaintenance: true });
    assert.deepEqual(late.items.map((i) => i.ts), [5000], 'only the maintenance line at 5000 is at or after 4000; the malformed-ts line is not');
    assert.equal(late.digest.total, 0, 'digest: no non-maintenance events since 4000');
    assert.equal(late.digest.lastAt, null);

    const strLate = buildActivity(store, { limit: 20, since: '4000', includeMaintenance: true });
    assert.deepEqual(strLate.items.map((i) => i.ts), [5000]);
    for (const opts of [{}, { includeMaintenance: true }, { since: 2000 }, { since: '2000' }, { since: 4000 }, { since: '4000' }]) {
      assert.equal(buildActivity(store, { limit: 20, ...opts }).items.some((i) => i.ts === 0), false, `no ts-0 ghost item for ${JSON.stringify(opts)}`);
    }
  });
});

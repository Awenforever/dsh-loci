import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 184 (8.6.134) — search() page size: a finite number or a non-blank numeric string, nothing else.
 *
 * Observed on the 8.6.133 source (probe-search-r184.mjs against a throwaway store with 15 matching notes; the
 * normalization was `Number(scoped.limit ?? 10)`):
 *   limit: true   -> reported limit 1, returned 1 hit, hasMore true   (caller never asked for a one-hit page)
 *   limit: false  -> 1;  limit: '' / '   ' -> 1;  limit: [] -> 1;  limit: [5] -> 5;
 *   limit: { valueOf: () => 5 } -> 5;  ({}, [2,3], NaN, 'abc' already gave the default 10)
 *   numbers: 0 / -3 -> 1, 2.5 -> 2, 100 / Infinity -> 50, '3' / ' 3 ' -> 3, '0x10' -> 16, 'Infinity' -> 50.
 * 8.6.115 had already made NaN / non-numeric fall back to 10 and floored/clamped finite numbers; the remaining
 * coercions (booleans, arrays, blank strings, valueOf objects) are the same family as cfg() 8.6.131, budget 8.6.132
 * and the mu clock 8.6.133. Now only typeof number or a non-blank string counts; everything else -> default 10, and
 * the documented numeric behaviour is unchanged. r164's "as before" assertions for true / [] / [5] were updated.
 */
async function fixture(t) {
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  for (let i = 1; i <= 15; i += 1) {
    h.store.write({ ...fields, class: 'episode', title: `r184 note ${i}`, body: `r184marker note ${i}.`, evidence: { quote: `r184 p${i}` } });
  }
  return h;
}

test('search(): booleans, arrays, objects, blank strings and non-numeric strings all take the default page size 10', async (t) => {
  const h = await fixture(t);
  const base = { query: 'r184marker', scopeKeys: [h.scopes.workspace], statuses: ['active'] };
  for (const limit of [undefined, null, NaN, 'abc', 'NaN', {}, [2, 3], { valueOf: () => 5 }, true, false, [], [5], [0], '', '   ', '\t']) {
    const r = await search(h.store, { ...base, limit });
    assert.equal(r.error, undefined, `limit ${JSON.stringify(limit)} has no error`);
    assert.equal(r.limit, 10, `limit ${JSON.stringify(limit)} reports the default 10`);
    assert.equal(r.total, 15);
    assert.equal(r.returned, 10, `limit ${JSON.stringify(limit)} returns 10 hits`);
    assert.equal(r.hits.length, 10);
    assert.equal(r.hasMore, true);
  }
});

test('search(): documented numeric cases are unchanged (0/negative -> 1, fractions floor, Infinity and >50 -> 50, numeric strings accepted)', async (t) => {
  const h = await fixture(t);
  const base = { query: 'r184marker', scopeKeys: [h.scopes.workspace], statuses: ['active'] };
  const cases = [[0, 1], [-3, 1], [-Infinity, 1], [1, 1], [7, 7], [50, 50], [100, 50], [Infinity, 50], ['3', 3], [' 3 ', 3], ['0x10', 16], ['Infinity', 50], [' 50 ', 50]];
  for (const [limit, expected] of cases) {
    const r = await search(h.store, { ...base, limit });
    assert.equal(r.error, undefined, `limit ${String(limit)}`);
    assert.equal(r.limit, expected, `limit ${String(limit)} -> ${expected}`);
    assert.equal(r.returned, Math.min(expected, 15));
    assert.equal(r.hits.length, Math.min(expected, 15));
    assert.equal(r.hasMore, expected < 15, `hasMore for limit ${String(limit)}`);
  }
  for (const [limit, expected] of [[2.5, 2], [2.9, 2], [3.7, 3]]) {
    const r = await search(h.store, { ...base, limit });
    assert.equal(r.limit, expected, `fractional ${limit} floors to ${expected}`);
    assert.equal(r.returned, expected);
  }
  assert.equal((await search(h.store, { ...base, limit: 50 })).hasMore, false);
});

test('search(): the empty-query (listRecent) path uses the same normalized page size', async (t) => {
  const h = await fixture(t);
  const base = { query: '', scopeKeys: [h.scopes.workspace], statuses: ['active'] };
  const bad = await search(h.store, { ...base, limit: true });
  assert.equal(bad.error, undefined);
  assert.equal(bad.limit, 10, 'listRecent: boolean limit → default 10');
  assert.equal(bad.returned, 10);
  assert.equal(bad.hits.length, 10);
  const arr = await search(h.store, { ...base, limit: [5] });
  assert.equal(arr.limit, 10, 'listRecent: array limit → default 10');
  assert.equal(arr.returned, 10);
  const ok = await search(h.store, { ...base, limit: '3' });
  assert.equal(ok.limit, 3, 'listRecent: numeric string still accepted');
  assert.equal(ok.returned, 3);
  const zero = await search(h.store, { ...base, limit: 0 });
  assert.equal(zero.limit, 1);
  assert.equal(zero.returned, 1);
  // The empty-plan shortcut (no searchable token) reports the default too.
  const empty = await search(h.store, { query: '!!!', scopeKeys: [h.scopes.workspace], statuses: ['active'], limit: true });
  assert.equal(empty.total, 0);
  assert.equal(empty.limit, 10);
  assert.equal(empty.error, undefined);
});

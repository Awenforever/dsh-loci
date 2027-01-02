import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * Round 316 (8.6.261) — a closed `statuses` filter must close the empty-query listing even when `asOf` is set.
 *
 * Observed on the 8.6.260 source (temporary Store probe, two active entries, one fixed clock, asOf = clock + 1000):
 * `search(store, {query:'', scopeKeys, statuses: [], asOf: T})` returned total 2 with both entries; statuses 'active'
 * (a non-array), [''] and [null] returned the same 2 rows. The same closed value on a non-empty query returned 0, and
 * without asOf the listing returned 0; closed within / classes / tags with asOf already returned 0.
 *
 * Cause: filterSql() skips the status predicate when asOf is set (status is the present lifecycle), and the "empty
 * usable statuses matches nothing" `1 = 0` lived only in the asOf === undefined branch; listRecent() (empty query)
 * bypasses search()'s early closed-set return and reaches filterSql() directly.
 *
 * Also observed (probe-r316b.mjs, HEAD copy of store.js): Store.list({ scopeKeys, statuses: [], asOf: T }) — the panel
 * route's empty-query branch — returned total 2 while list({ scopeKeys, statuses: [] }) (no asOf) returned 0.
 *
 * Fix (comment notes 8.6.261 / round 316; only src/host/store/search.js and src/host/store/store.js changed):
 * filterSql() pushes `1 = 0` for a closed statuses filter in the asOf branch too, listRecent() passes `statusesClosed`
 * through, and Store.list() emits `AND 1 = 0` when statuses is empty in its as-of where clause.
 */
const T0 = Date.UTC(2027, 0, 2, 10, 0, 0);
const FIELDS = { class: 'episode', trustSource: 'tool', status: 'active' };
const write = (store, fields, title, body) => store.write({ ...FIELDS, ...fields, title, body, evidence: { quote: 'q' } }).entry;

function seeded(t) {
  const { store, scopes } = openTestStore(t, {}, { now: () => T0 });
  const fields = workspaceFields(scopes);
  const a = write(store, fields, 'r316 asof closed statuses alpha', 'r316 alpha body unique');
  const b = write(store, fields, 'r316 asof closed statuses beta', 'r316 beta body unique');
  return { store, scopes, a, b };
}

test('r316: closed statuses close an as-of listing while non-closed as-of listings keep their rows', async (t) => {
  const { store, scopes, a, b } = seeded(t);
  const scopeKeys = [scopes.workspace];
  const T = T0 + 1000;
  const run = (request) => search(store, { scopeKeys, limit: 10, detail: 'snippet', ...request });

  for (const value of [[], 'active', 5, [''], [null], [false], [{}]]) {
    const listing = await run({ query: '', statuses: value, asOf: T });
    assert.equal(listing.total, 0, `statuses ${JSON.stringify(value)} must close the as-of listing`);
    assert.equal(listing.hits.length, 0);
    assert.equal(listing.hasMore, false);
    const listingNoAsOf = await run({ query: '', statuses: value });
    assert.equal(listingNoAsOf.total, 0, `statuses ${JSON.stringify(value)} still closes the plain listing`);
    const query = await run({ query: 'r316 alpha', statuses: value, asOf: T });
    assert.equal(query.total, 0, `statuses ${JSON.stringify(value)} still closes a queried as-of search`);
  }

  // Control: a non-closed statuses value is the present lifecycle and stays skipped for as-of views, so the entries
  // current at T are listed with the same rows the default (omitted statuses) lists.
  const activeAsOf = await run({ query: '', statuses: ['active'], asOf: T });
  const defaultAsOf = await run({ query: '', asOf: T });
  assert.equal(activeAsOf.total, 2);
  assert.deepEqual(activeAsOf.hits.map((h) => h.id).sort(), [a.id, b.id].sort());
  assert.equal(defaultAsOf.total, 2, 'omitted statuses with asOf still lists the as-of rows');
  const mixedAsOf = await run({ query: '', statuses: ['active', ''], asOf: T });
  assert.equal(mixedAsOf.total, 2, 'a mixed statuses list keeps its usable value');

  // Other closed filters with asOf already returned nothing; the new branch must not change them.
  for (const request of [{ within: [''] }, { classes: [''] }, { tags: [''] }, { kinds: '' }]) {
    const closed = await run({ query: '', statuses: [], asOf: T, ...request });
    assert.equal(closed.total, 0);
  }
});

test('r316: cursor hashes distinguish a closed-statuses as-of listing from an open one', async (t) => {
  const { store, scopes } = seeded(t);
  const scopeKeys = [scopes.workspace];
  const T = T0 + 1000;
  const page = await search(store, { scopeKeys, query: '', statuses: ['active'], asOf: T, limit: 1, detail: 'snippet' });
  assert.equal(page.total, 2);
  assert.equal(page.hasMore, true);
  assert.ok(typeof page.cursor === 'string' && page.cursor.length > 0);
  const reuse = await search(store, { scopeKeys, query: '', statuses: [], asOf: T, limit: 1, detail: 'snippet', cursor: page.cursor });
  assert.equal(reuse.error, 'cursor-mismatch', 'a cursor from the open as-of listing cannot continue a closed one');
  assert.equal(reuse.total, 0);
  const second = await search(store, { scopeKeys, query: '', statuses: ['active'], asOf: T, limit: 1, detail: 'snippet', cursor: page.cursor });
  assert.equal(second.error, undefined);
  assert.equal(second.returned, 1, 'the open listing still paginates');
});

test('r316: Store.list() (the panel empty-query branch) closes an empty statuses list with asOf too', (t) => {
  const { store, scopes } = seeded(t);
  const scopeKeys = [scopes.workspace];
  const T = T0 + 1000;
  assert.equal(store.list({ scopeKeys, statuses: [] }).total, 0, 'empty statuses without asOf matched nothing already');
  assert.equal(store.list({ scopeKeys, statuses: [], asOf: T }).total, 0, 'empty statuses with asOf lists nothing');
  assert.equal(store.list({ scopeKeys, statuses: [], asOf: T, live: true }).total, 0, 'and with live:true too');
  assert.equal(store.list({ scopeKeys, statuses: ['active'], asOf: T }).total, 2, 'a non-empty statuses list is still the present lifecycle (skipped for asOf)');
  assert.equal(store.list({ scopeKeys, asOf: T }).total, 2, 'omitted statuses with asOf lists the as-of rows');
  // Presentation / asOf listing without a status restriction is unchanged.
  assert.equal(store.list({ scopeKeys, statuses: ['active'] }).total, 2);
});

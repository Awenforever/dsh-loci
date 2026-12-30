import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * Round 245 (8.6.193) — `statuses` and `tags` are filter arrays too: unusable entries must never crash SQLite or
 * silently widen the result set.
 *
 * Observed on the 8.6.192 source:
 *   - `statuses: 'active'` (a string, not an array) threw `base.statuses.map is not a function`; `statuses: [false]`
 *     reached SQLite and threw `Provided value cannot be bound to SQLite parameter 2`.
 *   - `tags: 'needle'` (a string) was silently ignored as a tag filter, so the caller got every entry instead of the
 *     tagged ones; `tags: 5` threw `(request.tags ?? []) is not iterable` in the cursor hash.
 *   - a mixed `tags: ['', 'needle']` matched nothing because the unusable empty tag took part in the AND clause.
 *
 * Contract after the fix: supplied values are normalized to usable non-empty strings; usable entries in a mixed list
 * keep working; a non-array supplied value or a non-empty array with no usable entry closes the result set (empty page,
 * with cursor-invalid / cursor-mismatch preserved). Omitted/null `statuses` stays ['active']; `statuses: []` already
 * matched nothing; `tags: []` stays the documented no-tag-filter.
 */

const write = (store, scopes, overrides) =>
  store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: 'r245 marker entry',
    body: 'r245 marker body',
    ...overrides,
  }).entry;

function seeded(t) {
  const { store, scopes } = openTestStore(t);
  const plain = write(store, scopes, { title: 'r245 marker plain' });
  const needle = write(store, scopes, { title: 'r245 marker needle', tags: ['needle'] });
  const other = write(store, scopes, { title: 'r245 marker other', tags: ['other'] });
  const both = write(store, scopes, { title: 'r245 marker both', tags: ['needle', 'other'] });
  return { store, scopes, plain, needle, other, both };
}

const base = { query: 'r245 marker', limit: 10, detail: 'snippet' };

test('unusable statuses values close both branches instead of throwing or widening', async (t) => {
  const { store, scopes } = seeded(t);
  const open = await search(store, { ...base, scopeKeys: [scopes.workspace], statuses: ['active'] });
  assert.equal(open.total, 4, 'the readable active entries are visible');

  for (const value of ['active', 5, [''], [null], [false], [{}], ['', null]]) {
    const query = await search(store, { ...base, scopeKeys: [scopes.workspace], statuses: value });
    assert.equal(query.total, 0, `statuses ${JSON.stringify(value)} must match nothing`);
    assert.equal(query.hits.length, 0);
    const recent = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], statuses: value });
    assert.equal(recent.total, 0, `statuses ${JSON.stringify(value)} must close the listing too`);
    assert.equal(recent.hits.length, 0);
  }

  const mixed = await search(store, { ...base, scopeKeys: [scopes.workspace], statuses: ['active', ''] });
  assert.equal(mixed.total, 4, 'a mixed statuses list keeps its usable entry');
  const omitted = await search(store, { ...base, scopeKeys: [scopes.workspace] });
  assert.equal(omitted.total, 4, 'omitted statuses still defaults to active');
  const empty = await search(store, { ...base, scopeKeys: [scopes.workspace], statuses: [] });
  assert.equal(empty.total, 0, 'statuses: [] still matches nothing');
});

test('unusable or non-array tags close both branches; empty tags stay no filter', async (t) => {
  const { store, scopes } = seeded(t);
  const tagged = await search(store, { ...base, scopeKeys: [scopes.workspace], tags: ['needle'] });
  assert.equal(tagged.total, 2, 'tags needle matches the two entries carrying it');

  for (const value of ['needle', 5, false, [''], [null], [false], [{}]]) {
    const query = await search(store, { ...base, scopeKeys: [scopes.workspace], tags: value });
    assert.equal(query.total, 0, `tags ${JSON.stringify(value)} must not widen a query`);
    assert.equal(query.hits.length, 0);
    const recent = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], tags: value });
    assert.equal(recent.total, 0, `tags ${JSON.stringify(value)} must close the listing too`);
    assert.equal(recent.hits.length, 0);
  }

  const mixed = await search(store, { ...base, scopeKeys: [scopes.workspace], tags: ['', null, 'needle'] });
  assert.equal(mixed.total, 2, 'a mixed tags list keeps the usable tag instead of matching nothing');
  const both = await search(store, { ...base, scopeKeys: [scopes.workspace], tags: ['needle', 'other'] });
  assert.equal(both.total, 1, 'named tags still combine with AND');
  const empty = await search(store, { ...base, scopeKeys: [scopes.workspace], tags: [] });
  assert.equal(empty.total, 4, 'tags: [] remains no tag filter');
  const emptyListing = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], tags: [] });
  assert.equal(emptyListing.total, 4);
});

test('cursor validation survives closed statuses and tags on both branches', async (t) => {
  const { store, scopes } = seeded(t);
  const openPage = await search(store, { ...base, scopeKeys: [scopes.workspace], limit: 1 });
  assert.ok(openPage.cursor);
  for (const key of ['statuses', 'tags']) {
    const invalid = await search(store, { ...base, scopeKeys: [scopes.workspace], [key]: [''], cursor: 'zzz' });
    assert.equal(invalid.error, 'cursor-invalid', `${key}: undecodable cursor refused first`);
    const mismatch = await search(store, { ...base, scopeKeys: [scopes.workspace], [key]: [''], cursor: openPage.cursor });
    assert.equal(mismatch.error, 'cursor-mismatch', `${key}: an open cursor cannot page a closed result set`);
  }

  const openList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], limit: 1 });
  assert.ok(openList.cursor);
  for (const key of ['statuses', 'tags']) {
    const invalidList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], [key]: [''], cursor: 'zzz' });
    assert.equal(invalidList.error, 'cursor-invalid');
    const mismatchList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], [key]: [''], cursor: openList.cursor });
    assert.equal(mismatchList.error, 'cursor-mismatch');
  }
});

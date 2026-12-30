import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../src/host/store/search.js';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 244 (8.6.192) — arrays that name a filter but contain no usable entry must not silently widen.
 *
 * Observed on the 8.6.191 source:
 *   - `classes: ['']` (or `[null]`, `[false]`, `[{}]`) was filtered to `[]` and therefore added no class clause, so a
 *     caller asking for one class silently got every class; `kinds` shares the same loop.
 *   - `scopeKeys: ['']` (or another unusable entry) was not treated as a supplied read set with no readable key. The
 *     query happened to match nothing through `scope_key IN ('')`, but `queryHash`/`hashForListing` joined the raw
 *     keys to `''`, so a cursor from the open whole-tree result could page the closed call instead of being refused;
 *     a non-scalar entry could also reach SQLite as an unbound parameter type.
 *
 * An empty `classes: []` / `kinds: []` stays "no class filter" (existing documented behaviour) and an empty
 * `scopeKeys: []` stays closed (8.6.190). Mixed arrays keep only their usable entries.
 */

function record(playground, sessionId, fields) {
  const defs = createTools({ store: playground.store, config: (key) => DEFAULTS[key], log: undefined });
  return defs
    .find((definition) => definition.name === 'loci_record')
    .execute(
      { evidence: 'tool/call 1', ...fields },
      { agent: { session: { id: sessionId, header: { cwd: playground.home, agentPreset: 'ptc' } } }, signal: { aborted: false } },
    );
}

async function seeded(t) {
  const { store, scopes } = openTestStore(t);
  const playground = { store, home: scopes.cwd };
  const a = await record(playground, 'session-r244-a', { class: 'episode', title: 'r244 alpha marker', body: 'first body', situation: 's', attempt: 'a', outcome: 'o', next: 'n' });
  const b = await record(playground, 'session-r244-b', { class: 'episode', title: 'r244 beta marker', body: 'second body', situation: 's', attempt: 'a', outcome: 'o', next: 'n' });
  const c = await record(playground, 'session-r244-c', { class: 'boundary', title: 'r244 rule marker', body: 'rule body', constraint: 'r244 must stay closed' });
  return { store, scopes, a, b, c };
}

const base = { statuses: ['active'], limit: 10, detail: 'snippet' };

test('unusable scopeKeys entries close the read set, still accept mixed usable keys, and refuse open cursors', async (t) => {
  const { store, scopes } = await seeded(t);
  const open = await search(store, { ...base, query: 'r244 marker' });
  assert.equal(open.total, 3, 'omitted scopeKeys still searches the whole tree');

  for (const unusable of [[''], [null], [false], [{}]]) {
    const query = await search(store, { ...base, query: 'r244 marker', scopeKeys: unusable });
    assert.equal(query.total, 0, `scopeKeys ${JSON.stringify(unusable)} must match nothing`);
    assert.equal(query.hits.length, 0);
    const recent = await search(store, { ...base, query: '', scopeKeys: unusable });
    assert.equal(recent.total, 0, `scopeKeys ${JSON.stringify(unusable)} must close the listing too`);
    assert.equal(recent.hits.length, 0);
  }

  const mixed = await search(store, { ...base, query: 'r244 marker', scopeKeys: ['', null, scopes.workspace] });
  assert.equal(mixed.total, 3, 'a mixed list keeps its usable workspace key');

  const openPage = await search(store, { ...base, limit: 1, query: 'r244 marker' });
  assert.ok(openPage.cursor);
  const invalid = await search(store, { ...base, query: 'r244 marker', scopeKeys: [''], cursor: 'zzz' });
  assert.equal(invalid.error, 'cursor-invalid');
  const mismatch = await search(store, { ...base, query: 'r244 marker', scopeKeys: [''], cursor: openPage.cursor });
  assert.equal(mismatch.error, 'cursor-mismatch', 'an open cursor cannot page a closed read set');

  const openList = await search(store, { ...base, limit: 1, query: '' });
  assert.ok(openList.cursor);
  const invalidList = await search(store, { ...base, query: '', scopeKeys: [''], cursor: 'zzz' });
  assert.equal(invalidList.error, 'cursor-invalid');
  const mismatchList = await search(store, { ...base, query: '', scopeKeys: [''], cursor: openList.cursor });
  assert.equal(mismatchList.error, 'cursor-mismatch');
});

test('a non-empty classes or kinds list with no usable entry closes both search branches', async (t) => {
  const { store } = await seeded(t);
  for (const key of ['classes', 'kinds']) {
    for (const unusable of [[''], [null], [false], [{}]]) {
      const query = await search(store, { ...base, query: 'r244 marker', [key]: unusable });
      assert.equal(query.total, 0, `${key}: ${JSON.stringify(unusable)} must not widen to every class`);
      assert.equal(query.hits.length, 0);
      const recent = await search(store, { ...base, query: '', [key]: unusable });
      assert.equal(recent.total, 0, `${key}: ${JSON.stringify(unusable)} must close the listing too`);
      assert.equal(recent.hits.length, 0);
    }
  }
});

test('empty class filters stay no-filter and mixed class filters keep only usable classes', async (t) => {
  const { store } = await seeded(t);
  const all = await search(store, { ...base, query: 'r244 marker', classes: [] });
  assert.equal(all.total, 3, 'classes: [] remains no class filter');
  const allKinds = await search(store, { ...base, query: 'r244 marker', kinds: [] });
  assert.equal(allKinds.total, 3, 'kinds: [] remains no class filter');
  const episodes = await search(store, { ...base, query: 'r244 marker', classes: ['', null, 'episode'] });
  assert.equal(episodes.total, 2, 'a mixed classes list keeps its usable episode class');
  const boundaries = await search(store, { ...base, query: 'r244 marker', kinds: ['', null, 'boundary'] });
  assert.equal(boundaries.total, 1, 'a mixed kinds list keeps its usable boundary class');
});

test('cursor validation survives a closed class filter', async (t) => {
  const { store } = await seeded(t);
  const openPage = await search(store, { ...base, limit: 1, query: 'r244 marker' });
  assert.ok(openPage.cursor);
  const invalid = await search(store, { ...base, query: 'r244 marker', classes: [''], cursor: 'zzz' });
  assert.equal(invalid.error, 'cursor-invalid');
  const mismatch = await search(store, { ...base, query: 'r244 marker', classes: [''], cursor: openPage.cursor });
  assert.equal(mismatch.error, 'cursor-mismatch');

  const openList = await search(store, { ...base, limit: 1, query: '' });
  assert.ok(openList.cursor);
  const invalidList = await search(store, { ...base, query: '', classes: [''], cursor: 'zzz' });
  assert.equal(invalidList.error, 'cursor-invalid');
  const mismatchList = await search(store, { ...base, query: '', classes: [''], cursor: openList.cursor });
  assert.equal(mismatchList.error, 'cursor-mismatch');
});

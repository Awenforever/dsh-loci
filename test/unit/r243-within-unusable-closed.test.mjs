import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../src/host/store/search.js';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 243 (8.6.191) — a supplied non-empty `within` with no usable node id closes search(); it must never widen
 * back to the whole tree. An empty `within: []` keeps its documented whole-tree default, and unusable `excluding`
 * entries subtract nothing.
 *
 * Observed on the 8.6.190 source: `partitionSql()` filtered `within` down to non-empty strings and then saw no
 * clauses when the supplied list became empty (for example `within: ['']` or `within: [null]`), returning `1=1`.
 * A caller that asked to narrow to a subtree silently got every entry in its scope. The listing branch shares the
 * same helper; the cursor hash also joined the filtered list to '', so a cursor from the open result set could even
 * page the narrowed call instead of being refused.
 */

function record(playground, sessionId, title, body) {
  const defs = createTools({ store: playground.store, config: (key) => DEFAULTS[key], log: undefined });
  return defs
    .find((definition) => definition.name === 'loci_record')
    .execute(
      {
        class: 'episode',
        title,
        body,
        situation: 's',
        attempt: 'a',
        outcome: 'o',
        next: 'n',
        evidence: 'tool/call 1',
      },
      { agent: { session: { id: sessionId, header: { cwd: playground.home, agentPreset: 'ptc' } } }, signal: { aborted: false } },
    );
}

async function seeded(t) {
  const { store, scopes } = openTestStore(t);
  const playground = { store, home: scopes.cwd };
  const a = await record(playground, 'session-r243-a', 'r243 alpha marker', 'first body');
  const b = await record(playground, 'session-r243-b', 'r243 beta marker', 'second body');
  return { store, scopes, a, b };
}

const base = { statuses: ['active'], limit: 10, detail: 'snippet' };

test('a supplied non-empty within with no usable node id matches nothing on both search branches', async (t) => {
  const { store, scopes } = await seeded(t);
  const open = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace] });
  assert.equal(open.total, 2, 'the readable scope sees both entries');

  for (const unusable of [[''], [null], [false], [{}], ['', null]]) {
    assert.ok(unusable.length > 0);
    const query = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace], within: unusable });
    assert.equal(query.total, 0, `within ${JSON.stringify(unusable)} must not widen a query to the whole tree`);
    assert.equal(query.hits.length, 0);
    const recent = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], within: unusable });
    assert.equal(recent.total, 0, `within ${JSON.stringify(unusable)} must not widen an empty-query listing`);
    assert.equal(recent.hits.length, 0);
  }
});

test('an empty within stays the whole-tree default and unusable excluding entries subtract nothing', async (t) => {
  const { store, scopes } = await seeded(t);
  const emptyWithin = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace], within: [] });
  assert.equal(emptyWithin.total, 2, 'within: [] is still no partition');
  const emptyExcluding = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace], excluding: ['', null] });
  assert.equal(emptyExcluding.total, 2, 'an unusable excluding list removes nothing; it must not close or widen');
  const emptyListing = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], within: [] });
  assert.equal(emptyListing.total, 2);
});

test('mixed within keeps the usable node ids and ignores only the unusable entries', async (t) => {
  const { store, scopes, a } = await seeded(t);
  const mixed = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace], within: ['', null, a.entry.nodeId] });
  assert.equal(mixed.total, 1, 'one usable node id still narrows to that node');
  assert.equal(mixed.hits[0].id, a.entry.id);
});

test('cursor validation survives an unusable within on both branches', async (t) => {
  const { store, scopes } = await seeded(t);
  const open = await search(store, { ...base, limit: 1, query: 'r243 marker', scopeKeys: [scopes.workspace] });
  assert.ok(open.cursor, 'the open page has a cursor to try');
  const invalid = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace], within: [''], cursor: 'zzz' });
  assert.equal(invalid.error, 'cursor-invalid', 'an undecodable cursor is still refused first');
  const mismatch = await search(store, { ...base, query: 'r243 marker', scopeKeys: [scopes.workspace], within: [''], cursor: open.cursor });
  assert.equal(mismatch.error, 'cursor-mismatch', 'a cursor from an open result set cannot page a closed within');

  const openList = await search(store, { ...base, limit: 1, query: '', scopeKeys: [scopes.workspace] });
  assert.ok(openList.cursor, 'the open listing has a cursor to try');
  const invalidList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], within: [''], cursor: 'zzz' });
  assert.equal(invalidList.error, 'cursor-invalid');
  const mismatchList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], within: [''], cursor: openList.cursor });
  assert.equal(mismatchList.error, 'cursor-mismatch');
});

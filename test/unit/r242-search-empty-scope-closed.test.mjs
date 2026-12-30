import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../src/host/store/search.js';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 242 (8.6.190) — an explicitly empty `scopeKeys` array closes `search()`; omitting it keeps the whole-tree
 * default for within/excluding callers.
 *
 * Observed on the 8.6.189 source: `search(store, { query, scopeKeys: [] })` normalized the empty array to the same
 * shape as an omitted one, and `filterSql()` only added a scope clause when `scopeKeys.length > 0`. The query branch
 * therefore leaked every scope, and the empty-query listing branch (`listRecent()`, same filter) did too. The API
 * list route guarded this for its own caller (8.6.187), but the store-level contract still turned "this session can
 * read no scope" into "read everything". `within` / `excluding` callers omit `scopeKeys`, so omitting it must stay
 * open; only a supplied empty array means no readable scope.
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
  const a = await record(playground, 'session-r242-a', 'r242 alpha marker', 'first body');
  const b = await record(playground, 'session-r242-b', 'r242 beta marker', 'second body');
  return { store, scopes, playground, a, b };
}

const base = { statuses: ['active'], limit: 10, detail: 'snippet' };

test('an explicitly empty scopeKeys array closes both query search and empty-query listing', async (t) => {
  const { store, scopes } = await seeded(t);
  const open = await search(store, { ...base, query: 'r242 marker', scopeKeys: [scopes.workspace] });
  assert.equal(open.total, 2, 'the readable scope sees both entries');

  const closed = await search(store, { ...base, query: 'r242 marker', scopeKeys: [] });
  assert.equal(closed.total, 0, 'an explicit empty read set matches no query hits');
  assert.equal(closed.matchedTotal, 0);
  assert.equal(closed.hits.length, 0);

  const closedRecent = await search(store, { ...base, query: '', scopeKeys: [] });
  assert.equal(closedRecent.total, 0, 'an explicit empty read set lists no recent entries either');
  assert.equal(closedRecent.hits.length, 0);
});

test('omitting scopeKeys stays the whole-tree default, so within/excluding callers still work', async (t) => {
  const { store, a } = await seeded(t);
  const whole = await search(store, { ...base, query: 'r242 marker' });
  assert.equal(whole.total, 2, 'no scopeKeys property means the whole tree');
  const within = await search(store, { ...base, query: 'r242 marker', within: [a.entry.nodeId] });
  assert.equal(within.total, 1, 'a bare within partition still narrows the whole tree to one node');
  assert.equal(within.hits[0].id, a.entry.id);
});

test('an explicitly empty scopeKeys array intersected with within/excluding matches nothing', async (t) => {
  const { store, a } = await seeded(t);
  const narrowed = await search(store, { ...base, query: 'r242 marker', scopeKeys: [], within: [a.entry.nodeId] });
  assert.equal(narrowed.total, 0, 'a provenance partition can never widen a closed read set');
  const listed = await search(store, { ...base, query: '', scopeKeys: [], excluding: [] });
  assert.equal(listed.total, 0, 'the same intersection holds on the listing branch');
});

test('cursor validation survives the closed scope', async (t) => {
  const { store, scopes } = await seeded(t);
  const open = await search(store, { ...base, limit: 1, query: 'r242 marker', scopeKeys: [scopes.workspace] });
  assert.ok(open.cursor, 'the open page has a cursor to try');

  const invalid = await search(store, { ...base, query: 'r242 marker', scopeKeys: [], cursor: 'zzz' });
  assert.equal(invalid.error, 'cursor-invalid', 'an undecodable cursor is still refused first');
  const mismatch = await search(store, { ...base, query: 'r242 marker', scopeKeys: [], cursor: open.cursor });
  assert.equal(mismatch.error, 'cursor-mismatch', 'a cursor from an open result set cannot page a closed one');

  const openList = await search(store, { ...base, limit: 1, query: '', scopeKeys: [scopes.workspace] });
  assert.ok(openList.cursor, 'the open listing has a cursor to try');
  const invalidList = await search(store, { ...base, query: '', scopeKeys: [], cursor: 'zzz' });
  assert.equal(invalidList.error, 'cursor-invalid');
  const mismatchList = await search(store, { ...base, query: '', scopeKeys: [], cursor: openList.cursor });
  assert.equal(mismatchList.error, 'cursor-mismatch');
});

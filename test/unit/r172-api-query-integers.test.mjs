import assert from 'node:assert/strict';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 172 (8.6.123) — the panel's read routes parse numeric query parameters as whole numbers.
 *
 * Observed on the 8.6.122 source via probe-api-r172.mjs (throwaway store):
 *   /api/loci/knowledge?limit=abc   -> 400 {"error":"datatype mismatch"}   (NaN reached SQLite LIMIT)
 *   /api/loci/knowledge?limit=2.5   -> 400 {"error":"datatype mismatch"}   (fraction reached SQLite LIMIT)
 *   /api/loci/list?offset=abc       -> 400 {"error":"datatype mismatch"}   (NaN reached SQLite OFFSET)
 *   /api/loci/list?offset=1.5       -> 400 {"error":"datatype mismatch"}
 *   /api/loci/archived?offset=1.5   -> 400 {"error":"datatype mismatch"}
 *   /api/loci/list?offset=-1        -> 200 with offset -1 (negative offset echoed)
 *   /api/loci/activity?limit=abc    -> 200 with 0 items (NaN limit)
 *   /api/loci/audit?limit=abc       -> 200 with 0 events
 *   /api/loci/list?q=...&limit=abc  -> 200 limit 10 (search's NaN normalisation, not the route's default 20)
 * Now one helper (queryWhole) accepts digits only and clamps to the route's [min, max]; everything malformed gives the
 * route's default. No internal "datatype mismatch" leaks, no fractional / negative offset reaches SQLite.
 */
function mount(t) {
  const opened = openTestStore(t);
  const { store, scopes } = opened;
  const fields = workspaceFields(scopes);
  const ids = [];
  for (let i = 0; i < 25; i += 1) {
    ids.push(store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title: `r172 note ${String(i).padStart(2, '0')}`, body: `r172 marker body ${String(i).padStart(2, '0')}`, situation: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: { quote: `r172 q${i}` } }).entry.id);
  }
  const routes = new Map();
  const ctx = { get: (name) => (name === 'connection' ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } } : undefined) };
  registerApiRoutes(ctx, { store, paths: opened.paths, config: effectiveConfig({}), log: undefined, updates: undefined, version: '8.6.123' });
  const get = async (full) => {
    const u = new URL('http://local' + full);
    const handler = routes.get(u.pathname);
    assert.ok(handler, `route ${u.pathname} mounted`);
    const response = await handler(new Request(u));
    return { status: response.status, body: await response.json() };
  };
  return { ...opened, ids, get };
}

test('malformed limit / offset values never reach SQLite as NaN or fractions — 200 with the route default, no "datatype mismatch" leak', async (t) => {
  const h = mount(t);
  const malformedLimit = ['abc', '2.5', '-1', '1e2', '  ', '0x10', 'Infinity', '99999999999999999999'];
  for (const v of malformedLimit) {
    const k = await h.get(`/api/loci/knowledge?limit=${encodeURIComponent(v)}`);
    assert.equal(k.status, 200, `knowledge limit=${v}: ${JSON.stringify(k.body).slice(0, 120)}`);
    assert.equal(k.body.items.length, 4, `knowledge limit=${v} uses default 4`);
    const a = await h.get(`/api/loci/activity?limit=${encodeURIComponent(v)}`);
    assert.equal(a.status, 200, `activity limit=${v}`);
    assert.equal(a.body.items.length, 25, `activity limit=${v} uses default 40 (25 feed events)`);
    const au = await h.get(`/api/loci/audit?limit=${encodeURIComponent(v)}`);
    assert.equal(au.status, 200, `audit limit=${v}`);
    const auDefault = (await h.get('/api/loci/audit?limit=200')).body.events.length;
    assert.ok(auDefault > 0 && auDefault <= 200, 'audit has events to return');
    assert.equal(au.body.events.length, auDefault, `audit limit=${v} uses default 200 (25 fixture events), not empty`);
    const l = await h.get(`/api/loci/list?q=r172&limit=${encodeURIComponent(v)}`);
    assert.equal(l.status, 200, `list search limit=${v}`);
    assert.equal(l.body.limit, 20, `list search limit=${v} uses the route default 20`);
    assert.equal(l.body.returned, 20);
  }
  for (const v of ['abc', '1.5', '-1', '1e2', '  ', 'Infinity', '99999999999999999999']) {
    const l = await h.get(`/api/loci/list?offset=${encodeURIComponent(v)}`);
    assert.equal(l.status, 200, `list offset=${v}: ${JSON.stringify(l.body).slice(0, 120)}`);
    assert.equal(l.body.offset, 0, `list offset=${v} falls back to 0`);
    assert.equal(l.body.items.length, 25, `list offset=${v} lists from the start`);
    assert.equal(l.body.hasMore, false);
    const ar = await h.get(`/api/loci/archived?offset=${encodeURIComponent(v)}`);
    assert.equal(ar.status, 200, `archived offset=${v}`);
    assert.equal(ar.body.offset, 0, `archived offset=${v} falls back to 0`);
  }
});

test('valid whole numbers keep each route\'s clamping and paging: knowledge 1..20 default 4, activity 1..200 default 40, audit 1..500 default 200, list search 1..50 default 20, list/archived offsets from 0', async (t) => {
  const h = mount(t);
  // knowledge
  assert.equal((await h.get('/api/loci/knowledge?limit=2')).body.items.length, 2);
  assert.equal((await h.get('/api/loci/knowledge?limit=4')).body.items.length, 4);
  assert.equal((await h.get('/api/loci/knowledge?limit=0')).body.items.length, 1, '0 clamps to min 1');
  assert.equal((await h.get('/api/loci/knowledge?limit=999')).body.items.length, 20, '999 clamps to max 20');
  assert.equal((await h.get('/api/loci/knowledge')).body.items.length, 4, 'absent = default 4');
  // activity
  assert.equal((await h.get('/api/loci/activity?limit=2')).body.items.length, 2);
  assert.equal((await h.get('/api/loci/activity?limit=0')).body.items.length, 1);
  assert.equal((await h.get('/api/loci/activity?limit=999')).body.items.length, (await h.get('/api/loci/activity?limit=200')).body.items.length, '999 clamps to max 200');
  assert.equal((await h.get('/api/loci/activity')).body.items.length, (await h.get('/api/loci/activity?limit=40')).body.items.length, 'absent = default 40');
  // audit
  assert.equal((await h.get('/api/loci/audit?limit=2')).body.events.length, 2);
  assert.equal((await h.get('/api/loci/audit?limit=0')).body.events.length, 1);
  assert.equal((await h.get('/api/loci/audit?limit=999')).body.events.length, (await h.get('/api/loci/audit?limit=500')).body.events.length, '999 clamps to max 500');
  assert.equal((await h.get('/api/loci/audit')).body.events.length, (await h.get('/api/loci/audit?limit=200')).body.events.length, 'absent = default 200');
  // list with query
  const two = await h.get('/api/loci/list?q=r172&limit=2');
  assert.equal(two.status, 200); assert.equal(two.body.limit, 2); assert.equal(two.body.returned, 2); assert.equal(two.body.total, 25); assert.equal(two.body.hasMore, true);
  const zero = await h.get('/api/loci/list?q=r172&limit=0');
  assert.equal(zero.body.limit, 1); assert.equal(zero.body.returned, 1);
  const big = await h.get('/api/loci/list?q=r172&limit=999');
  assert.equal(big.body.limit, 50); assert.equal(big.body.returned, 25);
  const def = await h.get('/api/loci/list?q=r172');
  assert.equal(def.body.limit, 20); assert.equal(def.body.returned, 20); assert.equal(def.body.hasMore, true);
  // list without query: offset paging
  const first = await h.get('/api/loci/list');
  assert.equal(first.status, 200); assert.equal(first.body.offset, 0); assert.equal(first.body.items.length, 25); assert.equal(first.body.total, 25);
  const second = await h.get('/api/loci/list?offset=2');
  assert.equal(second.body.offset, 2); assert.equal(second.body.items.length, 23); assert.notEqual(second.body.items[0].id, first.body.items[0].id);
  const far = await h.get('/api/loci/list?offset=999');
  assert.equal(far.body.offset, 999); assert.equal(far.body.items.length, 0); assert.equal(far.body.hasMore, false);
  // archived offset paging
  for (const id of h.ids.slice(0, 3)) h.store.archive(id, true, { actor: 'panel' });
  const a0 = await h.get('/api/loci/archived');
  assert.equal(a0.status, 200); assert.equal(a0.body.offset, 0); assert.equal(a0.body.entries.length, 3); assert.equal(a0.body.total, 3);
  const a1 = await h.get('/api/loci/archived?offset=1');
  assert.equal(a1.body.offset, 1); assert.equal(a1.body.entries.length, 2); assert.equal(a1.body.hasMore, false);
  const a999 = await h.get('/api/loci/archived?offset=999');
  assert.equal(a999.body.offset, 999); assert.equal(a999.body.entries.length, 0);
});

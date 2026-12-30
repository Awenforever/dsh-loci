import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { effectiveConfig } from '../../src/host/config.js';

/**
 * Round 238 (8.6.187) — `/api/loci/list?q=…&scope=<kind>` must stay closed when that kind has no stored keys.
 *
 * Observed on the 8.6.186 source: the route derives `scopeKeys = adminScopeKeys(store, scope)`, which is `[]` when
 * the store contains no key of that kind. The empty-query branch calls `store.list({ scopeKeys: [] })`, which returns
 * nothing. The query branch calls `search(store, { query, scopeKeys: [] })`, and `search()` treats an empty
 * `scopeKeys` array as "no legacy scope filter" (the whole tree) — so `/api/loci/list?q=route&scope=session` on a
 * store with only workspace entries returned the workspace entry. That leaks other scopes through a scoped query.
 */

function mount(store) {
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? {
            fetch: {
              register: ({ path, fetch }) => {
                routes.set(path, fetch);
                return () => routes.delete(path);
              },
            },
          }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: {}, config: effectiveConfig({}), log: undefined, updates: undefined, version: '2.5.0' });
  return async (path) => {
    const handler = routes.get(path.split('?')[0]);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}`));
    return { status: response.status, body: await response.json() };
  };
}

const procedure = (fields, title, goal) => ({
  ...fields,
  class: 'procedure',
  title,
  body: `${title} body`,
  goal,
  whenCondition: 'when the service is healthy',
  steps: ['first step', 'second step'],
  outcomeKey: 'answer served',
  evidence: 'observed in an API list scope test',
  trustSource: 'tool',
  status: 'active',
});

test('GET /api/loci/list?q=… with a scope kind that has no stored keys returns an empty page, not other scopes', async (t) => {
  const { store, scopes } = openTestStore(t);
  store.write(procedure(workspaceFields(scopes), 'route fast path', 'Route tree goal'));
  const get = mount(store);

  const open = await get('/api/loci/list?q=route');
  assert.equal(open.status, 200);
  assert.equal(open.body.hits.length, 1, 'unfiltered admin query sees the workspace procedure');
  const workspace = await get('/api/loci/list?q=route&scope=workspace');
  assert.equal(workspace.status, 200);
  assert.equal(workspace.body.hits.length, 1, 'scope=workspace includes its own entry');

  for (const kind of ['session', 'global', 'project']) {
    const scoped = await get(`/api/loci/list?q=route&scope=${kind}`);
    assert.equal(scoped.status, 200, kind);
    assert.equal(scoped.body.hits.length, 0, `scope=${kind} has no stored keys and must not return workspace entries`);
    assert.equal(scoped.body.total, 0, `scope=${kind} total must be 0`);
    assert.equal(scoped.body.matchedTotal, 0, `scope=${kind} matchedTotal must be 0`);
    const listing = await get(`/api/loci/list?scope=${kind}`);
    assert.equal(listing.status, 200, kind);
    assert.equal(listing.body.items.length, 0, `empty-query listing for scope=${kind} must stay empty`);
    assert.equal(listing.body.total, 0, `empty-query listing total for scope=${kind} must be 0`);
  }

  const badCursor = await get('/api/loci/list?q=route&scope=session&cursor=zzz');
  assert.equal(badCursor.status, 200);
  assert.equal(badCursor.body.error, 'cursor-invalid', 'a bad cursor stays invalid even when the scope is closed');
});

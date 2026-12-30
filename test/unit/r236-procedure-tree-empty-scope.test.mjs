import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { effectiveConfig } from '../../src/host/config.js';
import { procedureBranchContext, readProcedureForest } from '../../src/host/store/procedure-tree.js';

/**
 * Round 236 (8.6.185) — an explicit empty scope list means "no readable scopes", not "all scopes".
 *
 * Observed on the 8.6.184 source: `readProcedureForest(db, { scopeKeys: [] })` treated the empty array as
 * "no filter" and returned every procedure. `GET /api/loci/procedure-tree?scope=session` (or `?scope=global`)
 * on a store whose only procedures live in a workspace got `adminScopeKeys` → [] (allScopeKeys has no key of
 * that kind), so the endpoint returned other scopes' procedures instead of an empty forest. The same helper
 * feeds model branch hints (through procedureBranchContext), so an empty readable set must be closed, not
 * opened to the store.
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
  evidence: 'observed in an empty-scope test',
  trustSource: 'tool',
  status: 'active',
});

test('readProcedureForest: explicit [] is a closed scope set (0 procedures), undefined keeps the store-wide view', (t) => {
  const { store, scopes } = openTestStore(t);
  const written = store.write(procedure(workspaceFields(scopes), 'workspace route', 'Route tree goal'));

  const closed = readProcedureForest(store.db, { scopeKeys: [] });
  assert.equal(closed.procedureCount, 0, 'empty scopeKeys must not return any procedure');
  assert.deepEqual(closed.roots, []);
  assert.equal(readProcedureForest(store.db, { scopeKeys: [scopes.workspace] }).procedureCount, 1);
  assert.equal(readProcedureForest(store.db, { scopeKeys: [scopes.session] }).procedureCount, 0);
  assert.equal(readProcedureForest(store.db).procedureCount, 1, 'omitted scopeKeys still means the whole store');
  const closedContext = procedureBranchContext(store, store.get(written.entry.id).entry, { scopeKeys: [] });
  assert.equal(closedContext.entryListed, false);
  assert.deepEqual(closedContext.branches, []);
});

test('GET /api/loci/procedure-tree honors a scope kind with no keys as empty, not as all procedures', async (t) => {
  const { store, scopes } = openTestStore(t);
  store.write(procedure(workspaceFields(scopes), 'workspace route', 'Route tree goal'));
  const get = mount(store);

  const all = await get('/api/loci/procedure-tree');
  assert.equal(all.status, 200);
  assert.equal(all.body.forest.procedureCount, 1, 'unfiltered view still sees the workspace procedure');

  for (const kind of ['session', 'global', 'project']) {
    const scoped = await get(`/api/loci/procedure-tree?scope=${kind}`);
    assert.equal(scoped.status, 200, kind);
    assert.equal(scoped.body.forest.procedureCount, 0, `scope=${kind} has no stored keys here and must return an empty forest`);
    assert.deepEqual(scoped.body.forest.roots, [], kind);
  }
});

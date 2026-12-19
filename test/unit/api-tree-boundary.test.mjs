import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { effectiveConfig } from '../../src/host/config.js';

/**
 * Route-level tests for the two empirical-prior v0 surfaces exposed to the panel: the read-only procedure tree and
 * the caller-driven boundary algebra. They were only tested at module level before; these exercise the HTTP handler
 * (JSON parsing, response view, 400 on bad operations) and assert that a refused operation writes nothing.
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
  const call = async (path, init) => {
    const handler = routes.get(path);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}`, init));
    return { status: response.status, body: await response.json() };
  };
  return {
    get: (path) => call(path),
    post: (path, value) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }),
  };
}

const procedure = (fields, title, goal, when, outcomeKey) => ({
  ...fields,
  class: 'procedure',
  title,
  body: `${title} 的正文步骤。`,
  goal,
  whenCondition: when,
  steps: ['first step', 'second step'],
  outcomeKey,
  evidence: 'observed in a route test',
  trustSource: 'tool',
  status: 'active',
});

const boundary = (fields, title, constraint, strength = 'hard') => ({
  ...fields,
  class: 'boundary',
  title,
  body: `${title} 的正文说明。`,
  whenCondition: constraint,
  strength,
  exceptions: [],
  evidence: { quote: 'operator observed a near miss' },
  trustSource: 'tool',
  status: 'active',
});

test('GET /api/loci/procedure-tree returns the grouped forest and never writes', async (t) => {
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);
  p.store.write(procedure(fields, 'route fast path', 'Route tree goal', 'when the service is healthy', 'answer served'));
  p.store.write(procedure(fields, 'route fallback', 'Route tree goal', 'when the service is degraded', 'answer served'));
  const before = p.store.list({ scopeKeys: [p.scopes.workspace], kinds: ['procedure'] }).total;
  const { status, body } = await mount(p.store).get('/api/loci/procedure-tree');
  assert.equal(status, 200);
  const root = body.forest.roots.find((entry) => entry.goalKey === 'route tree goal');
  assert.ok(root, 'the goal must appear in the forest');
  assert.equal(root.branches.length, 2);
  assert.equal(root.multiBranch, true);
  assert.deepEqual(root.outcomes.map((group) => group.interchangeable), [true]);
  assert.equal(root.outcomes[0].procedureIds.length, 2);
  assert.equal(body.forest.procedureCount, 2);
  assert.equal(p.store.list({ scopeKeys: [p.scopes.workspace], kinds: ['procedure'] }).total, before);
});

test('POST /api/loci/boundary-op applies relax, returns the boundary view and propagates validation errors as 400', async (t) => {
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);
  const target = p.store.write(boundary(fields, 'no unapproved deletion', 'must not delete production data without approval')).entry;
  const source = p.store.write(boundary(fields, 'ask before deletion', 'must not delete production data without approval')).entry;
  const api = mount(p.store);

  const relaxed = await api.post('/api/loci/boundary-op', {
    op: 'relax',
    id: target.id,
    strength: 'soft',
    addExceptions: ['read-only dashboards'],
    reason: 'read paths are legitimate',
  });
  assert.equal(relaxed.status, 200);
  assert.equal(relaxed.body.entry.id, target.id);
  assert.equal(relaxed.body.entry.strength, 'soft');
  assert.deepEqual(relaxed.body.entry.exceptions, ['read-only dashboards']);
  assert.equal(relaxed.body.entry.lineage.derivedFromBoundary, target.id);
  // The view never leaks the raw evidence body; it is the pure boundaryView shape.
  assert.deepEqual(Object.keys(relaxed.body.entry).sort(), ['archived', 'constraint', 'exceptions', 'id', 'lineage', 'revision', 'strength', 'title']);

  const revisionBefore = p.store.get(target.id).entry.revision;
  const badOp = await api.post('/api/loci/boundary-op', { op: 'explode', id: target.id, reason: 'x' });
  assert.equal(badOp.status, 400);
  assert.match(badOp.body.error, /op must be one of synthesize, split, relax, tighten, merge, resolve, retire/);

  const badMerge = await api.post('/api/loci/boundary-op', {
    op: 'merge',
    targetId: target.id,
    sourceIds: [source.id],
    exceptions: 'read-only dashboards',
    reason: 'invalid patch must be refused',
  });
  assert.equal(badMerge.status, 400);
  assert.match(badMerge.body.error, /exceptions must be an array of strings/);
  assert.equal(p.store.get(target.id).entry.revision, revisionBefore, 'a refused merge must not write the target');
  assert.equal(p.store.get(source.id).entry.status, 'active', 'a refused merge must not supersede the source');

  const noChange = await api.post('/api/loci/boundary-op', { op: 'relax', id: target.id, reason: 'nothing to change' });
  assert.equal(noChange.status, 400);
  assert.match(noChange.body.error, /made no change/);
});

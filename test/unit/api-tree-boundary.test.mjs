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
  assert.deepEqual(Object.keys(relaxed.body.entry).sort(), ['archived', 'constraint', 'exceptions', 'flags', 'id', 'lineage', 'revision', 'strength', 'title']);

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

/**
 * Round 74 — POST /api/loci/boundary-op returns the same public envelope the CLI `boundary-op --json` prints
 * (8.6.31): merge sources are superseded (status 'superseded', archivedAt null), so merge reports an empty `archived`
 * list and a `superseded` list instead of mislabeling them; synthesize reports its new id under `created` like split;
 * split, resolve and retire keep reporting what they archived. The raw module result keeps its legacy `archived` list.
 */
test('POST /api/loci/boundary-op reports merge sources as superseded (not archived), synthesize as created, and keeps archived for split/resolve/retire', async (t) => {
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);
  const a = p.store.write(boundary(fields, 'api envelope a', 'must api envelope a')).entry;
  const b = p.store.write(boundary(fields, 'api envelope b', 'must api envelope b')).entry;
  const c = p.store.write(boundary(fields, 'api envelope c', 'must api envelope c')).entry;
  const d = p.store.write(boundary(fields, 'api envelope d', 'must api envelope d')).entry;
  const e = p.store.write(boundary(fields, 'api envelope e', 'must api envelope e')).entry;
  const f = p.store.write(boundary(fields, 'api envelope f', 'must api envelope f')).entry;
  const g = p.store.write(boundary(fields, 'api envelope g', 'must api envelope g')).entry;
  const api = mount(p.store);

  const merged = await api.post('/api/loci/boundary-op', { op: 'merge', targetId: c.id, sourceIds: [d.id], title: 'api merged cd', body: 'api merged body', strength: 'soft', reason: 'same rule twice' });
  assert.equal(merged.status, 200, JSON.stringify(merged.body));
  assert.equal(merged.body.op, 'merge');
  assert.equal(merged.body.id, c.id);
  assert.deepEqual(merged.body.archived, [], 'merge archives nothing: sources are superseded');
  assert.deepEqual(merged.body.superseded, [d.id]);
  assert.equal(merged.body.created, undefined);
  assert.equal(merged.body.merged, undefined, 'the raw module field is not part of the envelope');
  assert.equal(merged.body.entry.id, c.id);
  assert.equal(merged.body.entry.revision, 2);
  assert.equal(merged.body.entry.title, 'api merged cd');
  assert.equal(merged.body.entry.strength, 'soft');
  assert.equal(merged.body.entry.constraint, 'must api envelope c', 'merge leaves the target constraint as it was');
  assert.equal(merged.body.entry.archived, false);
  assert.equal(p.store.get(d.id).entry.status, 'superseded');
  assert.equal(p.store.get(d.id).entry.archivedAt, null);

  const synthesized = await api.post('/api/loci/boundary-op', { op: 'synthesize', sourceIds: [a.id, b.id], title: 'api synth ab', body: 'api synth body', constraint: 'must api synth ab', strength: 'hard', reason: 'one root cause' });
  assert.equal(synthesized.status, 200, JSON.stringify(synthesized.body));
  assert.equal(synthesized.body.op, 'synthesize');
  assert.deepEqual(synthesized.body.created, [synthesized.body.id], 'synthesize reports its new id under created, like split');
  assert.deepEqual(synthesized.body.archived, [a.id, b.id]);
  assert.equal(synthesized.body.superseded, undefined);
  assert.equal(synthesized.body.entry.id, synthesized.body.id);
  assert.equal(synthesized.body.entry.revision, 1);
  assert.equal(synthesized.body.entry.title, 'api synth ab');
  assert.deepEqual(synthesized.body.entry.lineage.synthesizedFrom, [a.id, b.id]);

  const resolved = await api.post('/api/loci/boundary-op', { op: 'resolve', winnerId: e.id, loserIds: [f.id], strength: 'advisory', reason: 'operator settled on e' });
  assert.equal(resolved.status, 200, JSON.stringify(resolved.body));
  assert.equal(resolved.body.op, 'resolve');
  assert.deepEqual(resolved.body.archived, [f.id]);
  assert.equal(resolved.body.superseded, undefined);
  assert.equal(resolved.body.entry.id, e.id);
  assert.equal(resolved.body.entry.revision, 2);
  assert.equal(resolved.body.entry.strength, 'advisory');
  assert.notEqual(p.store.get(f.id).entry.archivedAt, null, 'a resolved-away loser is archived');

  const retired = await api.post('/api/loci/boundary-op', { op: 'retire', id: g.id, reason: 'retired in test' });
  assert.equal(retired.status, 200, JSON.stringify(retired.body));
  assert.equal(retired.body.op, 'retire');
  assert.deepEqual(retired.body.archived, [g.id]);
  assert.equal(retired.body.superseded, undefined);
  assert.equal(retired.body.created, undefined);
  assert.equal(retired.body.entry.archived, true);
});

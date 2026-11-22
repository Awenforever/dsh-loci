import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { effectiveConfig } from '../../src/host/config.js';

/** Mount the panel API against a fake connection service and hand back the GET caller. */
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
  const get = async (path) => {
    const handler = routes.get(path);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}`, { method: 'GET' }));
    return { status: response.status, body: await response.json() };
  };
  return { routes, get };
}

/**
 * The two Stats pictures read from the store instead of being assembled in the panel.
 *
 * `provenanceTree()` answers "where did this come from, and how much lives there"; `spaceShape()` answers "how is the memory
 * distributed, and how old is it". Both are derived on demand — the alternative, storing a summary, would be a second source of
 * truth for numbers the store can compute.
 */

const episode = (fields, title) => ({
  ...fields,
  class: 'episode',
  trustSource: 'user',
  title,
  body: `${title} 的正文说明。`,
  situation: 'a',
  attempt: 'b',
  outcome: 'c',
  next: 'd',
  evidence: `${title} 的正文说明。`,
});

test('the provenance tree counts live memories per node, once each', async (t) => {
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);

  const first = p.store.write(episode(fields, '第一条'));
  p.store.write(episode(fields, '第二条'));
  // Rewriting the first entry must not make it count twice: the tree counts live revisions, not history.
  p.store.update(first.entry.id, { body: '第一条 的正文被改写过。', evidence: '第一条 的正文被改写过。' });

  const view = p.store.provenanceTree();
  const workspace = view.nodes.find((node) => node.id === fields.scopeKey);

  assert.ok(workspace, 'the workspace that owns the entries appears in the tree');
  assert.equal(workspace.total, 2, 'two live entries, not three revisions');
  assert.equal(workspace.byClass.episode, 2, 'the per-class breakdown adds up');
  assert.ok(view.roots.length > 0, 'the tree has at least one root');
  assert.ok(
    view.nodes.every((node) => node.parentId === null || view.nodes.some((other) => other.id === node.parentId)),
    'every parent id resolves to a node in the same answer',
  );
});

test('the space shape reports regions and ages, and omits ages when none exist', async (t) => {
  const p = openTestStore(t);
  const empty = p.store.spaceShape();
  assert.equal(empty.total, 0);
  assert.equal(empty.ages, null, 'no entries means no age summary, not a mean of zero');

  const fields = workspaceFields(p.scopes);
  p.store.write(episode(fields, '有年龄的一条'));
  const shape = p.store.spaceShape();

  assert.equal(shape.total, 1);
  assert.equal(shape.regions.entrance, 1, 'a fresh entry sits at the entrance');
  assert.ok(shape.ages !== null, 'one entry is enough for a summary');
  assert.equal(shape.ages.count, 1);
  assert.equal(shape.ages.youngest, shape.ages.oldest, 'one entry has one age');
  assert.ok(shape.now >= 0, 'the clock is reported with the shape');
});

test('the space route serves both pictures in one answer', async (t) => {
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);
  p.store.write(episode(fields, '一张图里的一条'));
  const { get } = mount(p.store);

  const response = await get('/api/loci/space');
  assert.equal(response.status, 200);
  assert.ok(Array.isArray(response.body.tree.nodes), 'the tree comes back as nodes');
  assert.ok(response.body.shape !== undefined, 'the shape comes back beside it');
  assert.equal(response.body.shape.total, 1);
  assert.ok(Number.isFinite(response.body.generatedAt), 'the answer says when it was taken');
});

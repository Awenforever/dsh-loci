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

test('a node carries its leaves, and an untitled node is named by its newest memory', async (t) => {
  // The map's leaves are what a click expands to, and a session node has no title of its own — the store never records one. Naming it
  // by its newest memory is the difference between "session 3f9a4b…" and something a person can read.
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);

  const older = p.store.write(episode(fields, '先写的一条'));
  p.store.write(episode(fields, '后写的一条'));

  const { nodes } = p.store.provenanceTree();
  const node = nodes.find((entry) => entry.id === fields.scopeKey);

  assert.ok(node, 'the workspace appears in the tree');
  assert.equal(node.memories.length, 2, 'both memories hang off the node');
  const titles = node.memories.map((memory) => memory.title);
  assert.ok(titles.includes('先写的一条') && titles.includes('后写的一条'));
  for (const memory of node.memories) {
    assert.equal(memory.class, 'episode', 'a leaf says what kind of memory it is');
    assert.ok(Number.isFinite(memory.p), 'a leaf says where it sits');
    assert.ok(Number.isFinite(memory.bytes) && memory.bytes > 0, 'a leaf says how big it is');
    assert.equal(typeof memory.reads, 'number');
    assert.equal(typeof memory.region, 'string');
  }
  // Newest position first, so the display name is the most recent thing under the node.
  assert.ok(node.memories[0].p >= node.memories[node.memories.length - 1].p, 'leaves are ordered by position');

  // The node had no label of its own, so it took one from its newest memory.
  assert.equal(typeof node.label, 'string');
  assert.ok(node.label.length > 0, 'an untitled node gets a readable name');

  const fetched = p.store.get(older.entry.id).entry;
  assert.ok(fetched !== undefined, 'the leaves point at real entries');
});

test('a memory hangs off the session it was observed in, not off its write scope', async (t) => {
  // The bug this pins: the tree was built from `scope_key`, so thirteen memories written into the workspace scope all landed on the
  // workspace node and every session hung there empty. The memory's own provenance path is what says which session saw it.
  const p = openTestStore(t);
  const fields = workspaceFields(p.scopes);
  const workspaceId = p.scopes.workspace;
  const sessionA = `session:${'a'.repeat(8)}-1111`;
  const sessionB = `session:${'b'.repeat(8)}-2222`;
  const base = `user:local/device:d1/agent:a1/${workspaceId}`;

  p.store.write({ ...episode(fields, '会话 A 里记下的'), path: `${base}/${sessionA}`, nodeId: sessionA });
  p.store.write({ ...episode(fields, '会话 B 里记下的'), path: `${base}/${sessionB}`, nodeId: sessionB });
  // A second memory in session A, this time carrying the session's title snapshot.
  p.store.write({
    ...episode(fields, '会话 A 里记下的第二条'),
    path: `${base}/${sessionA}`,
    nodeId: sessionA,
    sourceSessionTitle: '排查代理端口',
  });

  const { nodes } = p.store.provenanceTree();
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const workspace = byId.get(workspaceId);
  const a = byId.get(sessionA);
  const b = byId.get(sessionB);

  assert.ok(workspace, 'the workspace is in the tree');
  assert.ok(a && b, 'both sessions are in the tree, created from the paths');
  assert.equal(a.memories.length, 2, 'session A holds both of its memories');
  const aTitles = a.memories.map((memory) => memory.title).sort();
  assert.deepEqual(aTitles, ['会话 A 里记下的', '会话 A 里记下的第二条'].sort(), 'session A holds both titles');
  assert.equal(b.memories.length, 1, 'session B holds its own memory');
  assert.equal(workspace.total, 3, 'the workspace counts all three memories its sessions hold');
  assert.equal(workspace.byClass.episode, 3, 'the class breakdown rolls up too');
  assert.equal(workspace.memories.length, 0, 'the workspace itself was not the observation');
  assert.equal(a.label, '排查代理端口', 'a session is named by the title its memories carry');
  assert.doesNotMatch(a.label, /记下的/, 'never by one of its own memories');
  assert.equal(b.label, '', 'an untitled session stays unnamed, so the panel shows the id rather than a topic');
});

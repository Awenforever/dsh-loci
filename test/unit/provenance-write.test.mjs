import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';
import { resolveChain } from '../../src/host/provenance.js';
import { SCHEMA_VERSION } from '../../src/host/store/schema.js';

/**
 * A recorded memory carries its provenance, end to end.
 *
 * Phase A of the refactor: the tree exists, the write path fills it, and the path is readable on the entry. These are
 * the assertions that make "recall is the boundary" possible later — without a trustworthy path on every result, a
 * reader has to open a memory to decide whether it applies.
 */

const record = (playground, args, sessionId = 'session-prov') => {
  const defs = createTools({ store: playground.store, config: (key) => DEFAULTS[key], log: undefined });
  return defs.find((definition) => definition.name === 'loci_record').execute(
    { class: 'episode', title: '一条经历', body: '内容。', situation: 's', attempt: 'a', outcome: 'o', next: 'n', ...args },
    { agent: { session: { id: sessionId, header: { cwd: playground.home, agentPreset: 'ptc' } } }, signal: { aborted: false } },
  );
};

test('a recorded memory carries five links from the user down to the session', async (t) => {
  const playground = openTestStore(t);
  const result = await record(playground, { evidence: 'tool/call 1', sessionTitle: '排查端口' });

  const entry = playground.store.get(result.entry.id).entry;
  const kinds = entry.path.split('/').filter(Boolean).map((id) => id.split(':')[0]);
  assert.deepEqual(kinds, ['user', 'device', 'agent', 'workspace', 'session']);
  assert.equal(entry.nodeId, 'session:session-prov');
  // The path ends with a slash so a prefix match means a subtree and nothing else.
  assert.ok(entry.path.endsWith('/'));
});

test('every node of the chain exists, with a label a reader can recognise', async (t) => {
  const playground = openTestStore(t);
  const result = await record(playground, { evidence: 'tool/call 1', sessionTitle: '排查端口' });

  const entry = playground.store.get(result.entry.id).entry;
  const ids = entry.path.split('/').filter(Boolean);
  const rows = playground.store.db.prepare('SELECT id, kind, label, aliases FROM node').all();
  const byId = new Map(rows.map((row) => [row.id, row]));

  for (const id of ids) assert.ok(byId.has(id), `node ${id} must exist, or the path points at nothing`);
  // A path whose labels are all empty explains nothing, which defeats the reason for storing it.
  assert.equal(byId.get('session:session-prov').label, '排查端口');
  // The agent node names the harness, not the preset: a memory that only reproduces on one version needs the version
  // in the path, while the preset describes the one conversation that wrote it.
  const agentNode = rows.find((row) => row.kind === 'agent');
  assert.match(agentNode.label, /^DeepSeek Harness /);
  assert.ok(JSON.parse(byId.get('session:session-prov').aliases).includes('preset:ptc'));
  assert.ok(byId.get('device:' + ids[1].split(':').slice(1).join(':')).label.length > 0);
});

test('a write from another session produces a sibling branch, not a corrupted path', async (t) => {
  const playground = openTestStore(t);
  const first = await record(playground, { evidence: 'e1', sessionTitle: '会话甲' });
  const second = await record(
    playground,
    {
      evidence: 'e2',
      sessionTitle: '会话乙',
      title: '另一条经历',
      body: '另一段内容。',
    },
    'session-other',
  );

  const a = playground.store.get(first.entry.id).entry;
  const b = playground.store.get(second.entry.id).entry;
  // Same root, same device, same agent and workspace: siblings differ only in the last segment.
  assert.equal(a.path.split('/').slice(0, 4).join('/'), b.path.split('/').slice(0, 4).join('/'));
  assert.notEqual(a.path, b.path);
});

test('the tree is not invented for paths that cannot be known', () => {
  // A chain with nothing supplied still has five links and says `unknown`, rather than omitting the middle and
  // producing a path that silently claims the session hangs directly off the device.
  const chain = resolveChain({ env: { DSH_LOCI_DEVICE_ID: 'fixed-device' } });
  assert.equal(chain.chain.length, 5);
  // The agent link names the harness and an unknown version: the kind of link is always known, only the value may not
  // be. A guessed version would be worse than an absent one, since the whole point is to answer only on this one?.
  assert.equal(chain.chain[2].id, 'agent:dsh@unknown');
  assert.equal(chain.chain[3].id, 'workspace:unknown');
  assert.equal(chain.chain[4].id, 'session:unknown');
});

test('a workspace key that already carries its prefix does not double it', () => {
  // `resolveScopes()` returns `workspace:<hash>`, and prefixing that naively gave `workspace:workspace:<hash>`: still
  // unique, but a node whose id lies about its shape, and which no subtree prefix computed from the other form matches.
  const chain = resolveChain({
    sessionId: 's',
    workspaceKey: 'workspace:abc123',
    agentPreset: 'ptc',
    env: { DSH_LOCI_DEVICE_ID: 'd' },
  });
  assert.ok(chain.path.includes('workspace:abc123/'));
  assert.ok(!chain.path.includes('workspace:workspace:'));
});

test('the schema is at the version that introduced the tree', () => {
  assert.ok(SCHEMA_VERSION >= 14, `the provenance columns need migration 14, schematic version is ${SCHEMA_VERSION}`);
});

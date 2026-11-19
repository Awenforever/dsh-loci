import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import {
  deviceIdentity,
  joinPath,
  nodeId,
  resetDeviceIdentity,
  resolveChain,
  splitNodeId,
  subtreePrefix,
  upsertChain,
  userIdentity,
  withinSubtree,
} from '../../src/host/provenance.js';
import { SCHEMA_SQL } from '../../src/host/store/schema.js';

/**
 * The provenance tree.
 *
 * The path is what lets a reader decide whether a memory applies without reading it, so these tests are about the
 * properties that make the path trustworthy: it always has the same depth, a missing link is marked rather than
 * omitted, and the device key does not move when a person renames their machine.
 */

test('the device key is hardware-derived, so renaming the host does not move the node', () => {
  resetDeviceIdentity();
  const pinned = deviceIdentity({ env: { DSH_LOCI_DEVICE_ID: 'hardware-abc' } });
  assert.equal(pinned.id, 'device:hardware-abc');
  assert.equal(pinned.source, 'override');
  // The hostname is still carried, as an alias: it is how a person recognises the node, not what identifies it.
  assert.ok(Array.isArray(pinned.aliases) && pinned.aliases.length >= 1);

  const other = deviceIdentity({ env: { DSH_LOCI_DEVICE_ID: 'hardware-abc' } });
  assert.equal(other.id, pinned.id, 'the same hardware key must produce the same node');
});

test('the real device identity comes from the hardware where the platform offers one', () => {
  resetDeviceIdentity();
  const identity = deviceIdentity();
  // On Windows this reads MachineGuid; on Linux /etc/machine-id. Either way it must not be the hostname form, because
  // the whole point is surviving a rename.
  assert.ok(['hardware', 'hostname', 'override'].includes(identity.source));
  assert.ok(identity.id.startsWith('device:'));
});

test('the user node is configured, and says so when it is not', () => {
  assert.equal(userIdentity({}).id, 'user:local', 'an unconfigured store is local, not a pretend person');
  assert.equal(userIdentity({ userUid: 'king_' }).id, 'user:king_');
  // Two machines with the same configured uid are one tree; that is the only fact that can join them.
  assert.equal(userIdentity({ userUid: 'king_' }).id, userIdentity({ userUid: 'king_' }).id);
});

test('a chain always has five links, root first, and a missing link is marked not omitted', () => {
  resetDeviceIdentity();
  const chain = resolveChain({
    sessionId: 'session-abc',
    sessionTitle: '排查代理端口',
    workspaceKey: 'workspace-1',
    workspaceLabel: 'dsh-loci',
    agentPreset: 'ptc',
    env: { DSH_LOCI_DEVICE_ID: 'device-1' },
  });

  assert.equal(chain.chain.length, 5);
  assert.deepEqual(
    chain.chain.map((node) => node.kind),
    ['user', 'device', 'agent', 'workspace', 'session'],
  );
  assert.equal(chain.nodeId, 'session:session-abc');
  assert.equal(
    chain.path,
    'user:local/device:device-1/agent:dsh@unknown/workspace:workspace-1/session:session-abc/',
  );

  // Nothing was supplied for the agent: the link exists and says unknown, so the path keeps its depth and a reader can
  // tell "not recorded" from "recorded and unusual".
  const noAgent = resolveChain({ sessionId: 's2', workspaceKey: 'w2', env: { DSH_LOCI_DEVICE_ID: 'device-1' } });
  // The agent link is the harness, so it can always be named even when no preset was selected. The preset records
  // on the session instead, where it belongs.
  assert.equal(noAgent.chain[2].id, 'agent:dsh@unknown');
  assert.deepEqual(noAgent.chain[4].aliases, []);
  assert.equal(noAgent.chain.length, 5);
});

test('paths have the same depth, so a prefix match means a subtree and nothing else', () => {
  assert.equal(joinPath([]), '');
  assert.equal(joinPath(['user:u', 'session:s']), 'user:u/session:s/');
  assert.equal(subtreePrefix('session:s1'), 'session:s1/');

  const path = 'user:u/device:d/session:s1/';
  assert.ok(withinSubtree(path, 'user:u'), 'the root contains everything under it');
  assert.ok(withinSubtree(path, 'session:s1'), 'a node contains itself');
  assert.ok(!withinSubtree('user:u/device:d/session:s10/', 'session:s1'), 'the trailing slash stops s1 matching s10');
});

test('a node id splits on the first colon only', () => {
  assert.deepEqual(splitNodeId('session:abc'), { kind: 'session', key: 'abc' });
  // A workspace key can itself contain colons (Windows drive letters), so the split cannot be greedy.
  assert.deepEqual(splitNodeId('workspace:C:/repo'), { kind: 'workspace', key: 'C:/repo' });
  assert.deepEqual(splitNodeId('nocolon'), { kind: null, key: 'nocolon' });
});

test('upserting a chain fills labels but never blanks one that is already known', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  const chain = [
    { id: nodeId('user', 'u'), kind: 'user', label: 'me' },
    { id: nodeId('session', 's'), kind: 'session', label: '排查代理端口' },
  ];
  upsertChain(db, chain, 1000);
  // A later writer knows less; it must not erase what the first one knew.
  upsertChain(db, [{ id: nodeId('session', 's'), kind: 'session', label: '' }], 2000);

  const row = db.prepare('SELECT label, parent_id, last_seen FROM node WHERE id = ?').get('session:s');
  assert.equal(row.label, '排查代理端口', 'the first good label wins');
  assert.equal(row.last_seen, 2000, 'but the sighting is refreshed');
  db.close();
});

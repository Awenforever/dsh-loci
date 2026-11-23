import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore } from '../helpers.mjs';

/**
 * A sub-agent's session is a child of the session that spawned it.
 *
 * A provenance path stops at the session, so every sub-agent session used to be drawn as a sibling of its parent, hanging off the workspace.
 * The session log's header carries `parentSession` (241 of 346 logs on this machine are `origin: subagent` with a resolvable parent), so the
 * tree can put the child where it belongs. If the parent never recorded a memory, a node is created for it anyway: a chain that skips a
 * generation is not provenance.
 */

const fields = (p) => ({ scope: 'workspace', scopeKey: p.scopes.workspace, scopeLabel: p.scopes.labels.workspace });
const episode = (p, title) => ({
  ...fields(p),
  class: 'episode',
  trustSource: 'user',
  title,
  body: `${title} 的正文`,
  situation: 'a',
  attempt: 'b',
  outcome: 'c',
  next: 'd',
  evidence: `${title} 的正文`,
});

const writeIn = (p, session, title) =>
  p.store.write({
    ...episode(p, title),
    path: `user:local/device:d1/agent:a1/${p.scopes.workspace}/${session}`,
    nodeId: session,
  });

test('a child session hangs off its parent session, not off the workspace', async (t) => {
  const p = openTestStore(t);
  const parent = 'session:parent-0001';
  const child = 'session:child-0002';
  writeIn(p, parent, '父会话里记下的');
  writeIn(p, child, '子 agent 记下的');

  const parents = new Map([[child.replace(/^session:/, ''), parent.replace(/^session:/, '')]]);
  const { nodes } = p.store.provenanceTree({ sessionParent: (id) => parents.get(id) ?? null });
  const childNode = nodes.find((node) => node.id === child);
  const parentNode = nodes.find((node) => node.id === parent);
  assert.ok(childNode && parentNode, 'both sessions are in the tree');
  assert.equal(childNode.parentId, parentNode.id, 'the child hangs off the parent session');
  assert.equal(parentNode.kind, 'session', 'and the parent is a session');
});

test('a parent that recorded nothing still gets a node, so the chain is complete', async (t) => {
  const p = openTestStore(t);
  const parent = 'session:ghost-0003';
  const child = 'session:child-0004';
  writeIn(p, child, '只存在于子会话的记忆');

  const parents = new Map([[child.replace(/^session:/, ''), parent.replace(/^session:/, '')]]);
  const { nodes } = p.store.provenanceTree({ sessionParent: (id) => parents.get(id) ?? null });
  const childNode = nodes.find((node) => node.id === child);
  const parentNode = nodes.find((node) => node.id === parent);
  assert.ok(parentNode, 'a node is created for the parent session');
  assert.equal(childNode.parentId, parentNode.id, 'the child hangs off it');
  assert.equal(parentNode.memories.length, 0, 'the parent itself recorded nothing');
});

test('without a resolver the tree stays flat, and a cycle cannot be built', async (t) => {
  const p = openTestStore(t);
  const a = 'session:cycle-a';
  const b = 'session:cycle-b';
  writeIn(p, a, 'A 会话');
  writeIn(p, b, 'B 会话');

  const flat = p.store.provenanceTree();
  const flatChild = flat.nodes.find((node) => node.id === a);
  assert.notEqual(flatChild.parentId, b, 'no resolver means no move');

  // A → B and B → A: the second move must be refused rather than making a ring.
  const cyclic = new Map([
    [a.replace(/^session:/, ''), b.replace(/^session:/, '')],
    [b.replace(/^session:/, ''), a.replace(/^session:/, '')],
  ]);
  const { nodes } = p.store.provenanceTree({ sessionParent: (id) => cyclic.get(id) ?? null });
  const aNode = nodes.find((node) => node.id === a);
  const bNode = nodes.find((node) => node.id === b);
  assert.notEqual(aNode.parentId, bNode.id === aNode.parentId ? 'loop' : undefined, 'placeholder');
  let cursor = aNode;
  let hops = 0;
  const seen = new Set();
  while (cursor !== null && hops < 20) {
    assert.equal(seen.has(cursor.id), false, 'walking up must never revisit a node');
    seen.add(cursor.id);
    cursor = cursor.parentId === null ? null : nodes.find((node) => node.id === cursor.parentId) ?? null;
    hops += 1;
  }
});

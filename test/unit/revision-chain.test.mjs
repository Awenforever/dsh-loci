import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore } from '../helpers.mjs';

/**
 * A memory's evolution is part of the tree.
 *
 * The old model replaced a memory in place: write it, correct it twice, and the space showed one leaf. The path — written, corrected,
 * compressed — is what a reader needs to judge whether to trust the entry, so every revision is a node below the session and the current
 * memory hangs off the newest one. The tree deepens by exactly the number of revisions, and an unrevised memory stays a single leaf.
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

test('each revision adds a node below the session, and the leaf sits on the newest', async (t) => {
  const p = openTestStore(t);
  const session = `session:${'a'.repeat(8)}-1111`;
  const base = `user:local/device:d1/agent:a1/${p.scopes.workspace}`;
  const written = p.store.write({
    ...episode(p, '会被改写两次的记忆'),
    path: `${base}/${session}`,
    nodeId: session,
  });
  p.store.update(written.entry.id, { class: 'episode', body: '第一次修正', change: 'wording' });
  p.store.update(written.entry.id, { class: 'episode', body: '第二次修正', change: 'wording' });

  const { nodes } = p.store.provenanceTree();
  const revisions = nodes.filter((node) => node.kind === 'revision').sort((a, b) => a.label.localeCompare(b.label));
  assert.deepEqual(revisions.map((node) => node.label), ['r2', 'r3'], 'one node per revision above the first');

  const holder = nodes.find((node) => node.id === revisions[0].parentId);
  assert.ok(holder, 'the first revision hangs off a real node');
  assert.equal(holder.kind, 'session', 'which is the session that recorded the memory');
  assert.equal(revisions[1].parentId, revisions[0].id, 'the second revision hangs off the first');

  const deepest = revisions[1];
  assert.equal(deepest.memories.length, 1, 'the current memory hangs off the newest revision');
  assert.equal(deepest.memories[0].id, written.entry.id);
  assert.equal(holder.memories.some((memory) => memory.id === written.entry.id), false, 'and no longer off the session');
});

test('a memory that was never revised keeps one leaf and no revision nodes', async (t) => {
  const p = openTestStore(t);
  p.store.write(episode(p, '没改过的记忆'));

  const { nodes } = p.store.provenanceTree();
  assert.equal(nodes.filter((node) => node.kind === 'revision').length, 0, 'nothing to show, nothing invented');
  const total = nodes.reduce((sum, node) => sum + node.memories.length, 0);
  assert.equal(total, 1, 'the memory is drawn once');
});

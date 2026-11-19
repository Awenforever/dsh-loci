import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Every aggregation rule a merge owes its parents.
 *
 * The data audit found these computed and then discarded — the same shape of bug as the merge's trust laundering: the
 * aggregation function returned the right answer and `merge()` did not write it. Each rule below fails independently,
 * which is why they are separate tests rather than one "merge works" assertion.
 */

const pair = (store, scopes) => {
  const a = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: '甲条目',
    body: '甲的内容。',
    tags: ['tagA'],
  }).entry;
  const b = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: '乙条目',
    body: '乙的内容。',
    tags: ['tagB'],
  }).entry;
  return { a, b };
};

test('a merge unions the hit sessions, because every one of them really happened', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = pair(store, scopes);
  store.recordHit(a.id, { sessionId: 'session-one', workspace: scopes.workspace });
  store.recordHit(b.id, { sessionId: 'session-two', workspace: 'workspace-elsewhere' });

  const merged = store.merge({ targetId: a.id, sourceIds: [b.id] });

  const ids = merged.entry.hitSessions.map((hit) => hit.id);
  // A set, not a count: both conversations needed knowledge that now lives in one place.
  assert.ok(ids.includes('session-one'), 'the target conversation must survive the merge');
  assert.ok(ids.includes('session-two'), 'the source conversation must survive too');
});

test('a merge unions machine flags', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = pair(store, scopes);
  store.db.prepare('UPDATE memory SET flags = ? WHERE id = ?').run(JSON.stringify(['secret-redacted']), a.id);
  store.db.prepare('UPDATE memory SET flags = ? WHERE id = ?').run(JSON.stringify(['instruction-like']), b.id);

  const merged = store.merge({ targetId: a.id, sourceIds: [b.id] });

  // A flag is an observation about the text, and the merged entry contains all of it.
  assert.deepEqual(
    [...merged.entry.flags].sort(),
    ['instruction-like', 'secret-redacted'],
    'the merged entry contains the material both flags were about',
  );
});

test('a merge keeps the most recent sighting of any parent', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = pair(store, scopes);
  store.db.prepare('UPDATE memory_usage SET last_injected_at = ?, inject_count = 2 WHERE id = ?').run(1000, a.id);
  store.db.prepare('UPDATE memory_usage SET last_injected_at = ?, inject_count = 5 WHERE id = ?').run(9000, b.id);

  store.merge({ targetId: a.id, sourceIds: [b.id] });

  const usage = store.db.prepare('SELECT inject_count, last_injected_at FROM memory_usage WHERE id = ?').get(a.id);
  assert.equal(Number(usage.inject_count), 5, 'the counter takes the maximum');
  // The merged entry was last needed when any of its parts was, so the timestamp takes the latest, not the survivor's.
  assert.equal(Number(usage.last_injected_at), 9000, 'the recency follows the most recent parent');
});

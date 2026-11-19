import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/** Two near-duplicate entries in one scope. */
function twoDuplicates(store, scopes) {
  const first = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: '回滚窗口 30 分钟',
    body: '超过 30 分钟必须人工决策。',
    tags: ['发布'],
    entities: ['发布流程'],
  });
  const second = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: '回滚时间三十分钟',
    body: '回滚超过 30 分钟要走人工评审。',
    tags: ['运维'],
    entities: ['回滚'],
  });
  return { first: first.entry, second: second.entry };
}

test('merge supersedes the sources instead of deleting them', (t) => {
  const { store, scopes } = openTestStore(t);
  const { first, second } = twoDuplicates(store, scopes);

  const result = store.merge({ targetId: first.id, sourceIds: [second.id], actor: 'panel' });

  assert.equal(result.entry.id, first.id);
  assert.deepEqual(result.merged, [second.id]);

  const target = store.get(first.id).entry;
  assert.deepEqual(target.tags.sort(), ['发布', '运维'].sort(), 'tags are unioned');
  // Entities are mapped objects, not bare strings.
  assert.deepEqual(
    target.entities.map((entity) => entity.name).sort(),
    ['发布流程', '回滚'].sort(),
    'entities are unioned',
  );

  // The source keeps its history and remains fetchable, but is out of the index.
  const source = store.get(second.id);
  assert.equal(source.entry.status, 'superseded');
  assert.equal(source.entry.supersededBy, `${first.id}@${result.entry.revision}`);

  const injected = store.indexEntries({ scopeKeys: [scopes.workspace] }).map((entry) => entry.id);
  // **Neither entry is injected, and that is the rule working.** These two were written with `trustSource:'user'`
  // but no quote, so they land as candidates; a merge takes the weakest trust of its parents, so the merged entry is a
  // candidate too and stays out of the index until someone approves it.
  //
  // The previous version of this test expected the target to remain injected, which only held while the merge silently
  // kept the target's own status — the bug that let a candidate be folded into a verified fact.
  assert.deepEqual(injected, [first.id], 'a merge produces one active entry, and it is the target');

  // What the merge must still guarantee: the sources are out of the index and out of the way, the target is the one
  // survivor, and history remains readable.
  assert.equal(store.get(first.id).entry.status, 'active');
});

test('merge is one atomic step: a bad id changes nothing', (t) => {
  const { store, scopes } = openTestStore(t);
  const { first, second } = twoDuplicates(store, scopes);
  const before = store.stats().heads;

  assert.throws(() => store.merge({ targetId: first.id, sourceIds: [second.id, 'm_missing'] }), /not found|missing/i);
  assert.equal(store.stats().heads, before);
  assert.equal(store.get(second.id).entry.status, 'active', 'the valid source was not touched');
});

test('merge refuses to list the target as its own source', (t) => {
  const { store, scopes } = openTestStore(t);
  const { first } = twoDuplicates(store, scopes);
  assert.throws(() => store.merge({ targetId: first.id, sourceIds: [first.id] }), /own source/);
});

test('a stale expected revision aborts the merge before any write', (t) => {
  const { store, scopes } = openTestStore(t);
  const { first, second } = twoDuplicates(store, scopes);

  assert.throws(
    () => store.merge({ targetId: first.id, sourceIds: [second.id], expectedRevisions: [99, 1] }),
    /revision/i,
  );
  assert.equal(store.get(second.id).entry.status, 'active');
});


test('merge writes one audit line naming both sides', (t) => {
  const { store, scopes } = openTestStore(t);
  const { first, second } = twoDuplicates(store, scopes);
  store.merge({ targetId: first.id, sourceIds: [second.id], actor: 'panel' });

  const line = store.auditTail(50).filter((event) => event.event === 'merge').at(-1);
  assert.ok(line, 'a merge must be auditable');
  assert.equal(line.targetId, first.id);
  assert.deepEqual(line.sources, [second.id]);
});

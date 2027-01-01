import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { search } from '../../src/host/store/search.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 293 (8.6.238) — lifecycle guards in Store actually fire.
 *
 * Observed on the 8.6.237 source: `#headRow()` returned only `{ row }`, so every `head.status === 'deleted'` guard
 * compared undefined: `store.update(deletedId, { body })` succeeded and wrote revision 2 active (resurrecting a
 * soft-deleted memory), the same resurrected a merged-away superseded source; merge accepted deleted target/source;
 * touch/contest/strengthen/proposeGraduation/recordHit/setPinned also ran on deleted entries. Merge also accepted
 * an archived participant, leaving the archived source superseded with archived_at set so archivedEntries listed it
 * and archive(id, false) answered with a superseded entry as if restored.
 *
 * The fix makes #headRow expose memory_head.status, requires an active head for those mutators/merge, refuses
 * superseded heads in archive/forget-nonpurge, restricts archivedEntries to active heads, and refuses archived
 * merge participants.
 */
const toolsFor = (store, config) =>
  Object.fromEntries(createTools({ store, config: (key) => config[key], log: undefined }).map((tool) => [tool.name, tool]));

test('r293: a soft-deleted entry cannot be resurrected by update or mutated; merge and model revise refuse it', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const config = effectiveConfig({});
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active' };
  const write = (title, body) => store.write({ ...base, title, body, evidence: { quote: 'probe' } }).entry;
  const deleted = write('r293 deleted entry', 'r293 deleted body v1');
  store.forget(deleted.id, { actor: 'panel' });
  assert.equal(store.get(deleted.id).entry.status, 'deleted');
  assert.equal(store.db.prepare('SELECT status FROM memory_head WHERE id = ?').get(deleted.id).status, 'deleted');

  assert.throws(() => store.update(deleted.id, { body: 'resurrected' }), /memory not found/);
  assert.throws(() => store.touch(deleted.id), /memory not found/);
  assert.throws(() => store.contest(deleted.id, { evidence: 'r293 doubt' }), /memory not found/);
  assert.throws(() => store.strengthen(deleted.id, { reason: 'r293' }), /memory not found/);
  assert.throws(() => store.proposeGraduation(deleted.id, { text: 'r293 rule', why: 'r293 why' }), /memory not found/);
  assert.throws(() => store.setPinned(deleted.id, true), /memory not found/);
  assert.equal(store.recordHit(deleted.id, { sessionId: 'r293-probe' }), null);

  // The deleted row is unchanged: still revision 1, head deleted, no live listing, no match.
  const after = store.db.prepare('SELECT revision, status, deleted_at FROM memory WHERE id = ? ORDER BY revision').all(deleted.id);
  assert.equal(after.length, 1, 'no new revision was written');
  assert.equal(after[0].revision, 1);
  assert.equal(after[0].status, 'deleted');
  assert.equal(store.get(deleted.id).entry.status, 'deleted');
  assert.equal(store.list({ scopeKeys: [base.scopeKey], live: true }).items.some((item) => item.id === deleted.id), false);
  const found = await search(store, { query: 'r293 deleted body', scopeKeys: [base.scopeKey], limit: 10, detail: 'snippet' });
  assert.equal(found.hits.some((hit) => hit.id === deleted.id), false);

  // Merge refuses a deleted target/source, and the model-facing revise path refuses a deleted id too.
  const target = write('r293 merge target', 'r293 target body');
  const deletedSource = write('r293 deleted source', 'r293 deleted source body');
  store.forget(deletedSource.id, { actor: 'panel' });
  assert.throws(() => store.merge({ targetId: deleted.id, sourceIds: [target.id], reason: 'r293' }), /memory not found/);
  assert.throws(() => store.merge({ targetId: target.id, sourceIds: [deletedSource.id], reason: 'r293' }), /memory not found/);
  assert.equal(store.get(deletedSource.id).entry.status, 'deleted');
  assert.equal(store.get(target.id).entry.revision, 1, 'refused merge wrote nothing to the target');

  const tools = toolsFor(store, config);
  const exec = fakeExec('session-test', home);
  await assert.rejects(
    () => tools.loci_revise.execute({ id: deleted.id, action: 'modify', content: 'r293 resurrect via tool', reason: 'r293' }, exec),
    /memory not found/,
  );
  assert.equal(store.get(deleted.id).entry.status, 'deleted');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE id = ?').get(deleted.id).n, 1);
});

test('r293: a merged-away superseded source is closed history; archivedEntries never lists a legacy superseded ghost', (t) => {
  const { store, scopes } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active' };
  const write = (title, body) => store.write({ ...base, title, body, evidence: { quote: 'probe' } }).entry;
  const target = write('r293 merge survivor', 'r293 survivor body');
  const source = write('r293 merge absorbed', 'r293 absorbed body');
  const merged = store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r293 fixture' });
  assert.deepEqual(merged.merged, [source.id]);
  assert.equal(store.get(source.id).entry.status, 'superseded');
  assert.equal(store.db.prepare('SELECT status FROM memory_head WHERE id = ?').get(source.id).status, 'superseded');

  assert.throws(() => store.update(source.id, { body: 'r293 resurrect merged source' }), /memory not found/);
  assert.throws(() => store.touch(source.id), /memory not found/);
  assert.throws(() => store.contest(source.id, { evidence: 'r293' }), /memory not found/);
  assert.throws(() => store.strengthen(source.id, { reason: 'r293' }), /memory not found/);
  assert.throws(() => store.proposeGraduation(source.id, { text: 'r293', why: 'r293' }), /memory not found/);
  assert.throws(() => store.forget(source.id, { mode: 'restore' }), /memory not found/);
  assert.throws(() => store.forget(source.id, { mode: 'soft' }), /memory not found/);
  assert.throws(() => store.merge({ targetId: source.id, sourceIds: [target.id], reason: 'r293' }), /memory not found/);
  assert.throws(() => store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r293' }), /memory not found/);
  assert.equal(store.recordHit(source.id, { sessionId: 'r293-probe' }), null);
  assert.equal(store.get(source.id).entry.status, 'superseded');
  assert.equal(store.get(source.id).entry.revision, 1);
  assert.equal(store.get(target.id).entry.revision, 2, 'only the original merge wrote the survivor');

  // A legacy row left by an older release (superseded head with archived_at set) is hidden from archivedEntries and
  // cannot be archived/restored; a genuine archived active entry is still listed and can be brought back.
  const ghost = write('r293 legacy ghost', 'r293 legacy ghost body');
  store.archive(ghost.id, true, { actor: 'panel' });
  store.db.prepare("UPDATE memory SET status = 'superseded' WHERE id = ?").run(ghost.id);
  store.db.prepare("UPDATE memory_head SET status = 'superseded' WHERE id = ?").run(ghost.id);
  const realArchived = write('r293 real archived', 'r293 archived body');
  store.archive(realArchived.id, true, { actor: 'panel' });
  const listed = store.archivedEntries({ scopeKeys: [base.scopeKey] });
  assert.equal(listed.total, 1, 'only the active archived head is listed');
  assert.deepEqual(listed.entries.map((entry) => entry.id), [realArchived.id]);
  assert.equal(listed.entries.some((entry) => entry.id === ghost.id), false, 'the superseded ghost is not listed');
  assert.throws(() => store.archive(ghost.id, false, { actor: 'panel' }), /superseded \(merged away\)/);
  assert.throws(() => store.archive(ghost.id, true, { actor: 'panel' }), /superseded \(merged away\)/);
  const restored = store.archive(realArchived.id, false, { actor: 'panel' });
  assert.equal(restored.status, 'active');
  assert.equal(restored.archivedAt, null);
});

test('r293: merge refuses archived participants (store and loci_revise) and keeps them set aside; clean merges still work', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const config = effectiveConfig({});
  const base = { ...workspaceFields(scopes), class: 'boundary', trustSource: 'user', status: 'active', strength: 'hard', exceptions: [] };
  const write = (title, body, extra = {}) => store.write({ ...base, title, body, whenCondition: 'r293 constraint', evidence: { quote: 'probe' }, ...extra }).entry;
  const archivedSource = write('r293 archived source rule', 'r293 archived source body', { tags: ['archived-tag'] });
  store.archive(archivedSource.id, true, { actor: 'panel' });
  const archivedTarget = write('r293 archived target rule', 'r293 archived target body');
  store.archive(archivedTarget.id, true, { actor: 'panel' });
  const liveTarget = write('r293 live target rule', 'r293 live target body');
  const liveSource = write('r293 live source rule', 'r293 live source body', { tags: ['live-tag'] });

  assert.throws(() => store.merge({ targetId: liveTarget.id, sourceIds: [archivedSource.id], reason: 'r293' }), /archived entry .*restore it before merging/);
  assert.throws(() => store.merge({ targetId: archivedTarget.id, sourceIds: [liveSource.id], reason: 'r293' }), /archived entry .*restore it before merging/);
  assert.throws(() => store.merge({ targetId: archivedTarget.id, sourceIds: [archivedSource.id], reason: 'r293' }), /archived entry .*restore it before merging/);

  const tools = toolsFor(store, config);
  const exec = fakeExec('session-test', home);
  await assert.rejects(
    () => tools.loci_revise.execute({ id: liveTarget.id, action: 'merge', target: [archivedSource.id], reason: 'r293 tool merge' }, exec),
    /archived entry .*restore it before merging/,
  );
  await assert.rejects(
    () => tools.loci_revise.execute({ id: archivedTarget.id, action: 'merge', target: [liveSource.id], reason: 'r293 tool merge' }, exec),
    /archived entry .*restore it before merging/,
  );

  // Nothing moved: both archived entries stay active+archived and listed, the live entries keep revision 1 and no tags.
  for (const archived of [archivedSource, archivedTarget]) {
    const entry = store.get(archived.id).entry;
    assert.equal(entry.status, 'active');
    assert.ok(Number.isFinite(entry.archivedAt));
    assert.equal(store.archivedEntries({ scopeKeys: [base.scopeKey] }).entries.some((item) => item.id === archived.id), true);
  }
  assert.equal(store.get(liveTarget.id).entry.revision, 1);
  assert.deepEqual(store.get(liveTarget.id).entry.tags, []);

  // An active merge still works through the tool (mutation path is guarded, not disabled).
  const toolMerge = await tools.loci_revise.execute({ id: liveTarget.id, action: 'merge', target: [liveSource.id], reason: 'r293 clean merge' }, exec);
  assert.deepEqual(toolMerge.merged, [liveSource.id]);
  assert.equal(store.get(liveTarget.id).entry.revision, 2);
  assert.equal(store.get(liveSource.id).entry.status, 'superseded');
  assert.deepEqual(store.get(liveTarget.id).entry.tags.sort(), ['live-tag']);
});

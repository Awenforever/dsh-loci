import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Archive is the third answer.
 *
 * Beside "keep" and "delete" there is a state a person actually reaches for: the memory is still true, and they simply
 * do not want it turning up any more. Deleting it would be a lie about the world; leaving it active is what makes
 * recall noisy. `archived_at` says exactly that, it is reversible, and it leaves no trace in the revision history
 * because nothing about the memory changed — only whether it participates.
 *
 * The flag has to mean something on both surfaces: out of recall, still readable by id and still listed in the panel.
 * A flag that only half works is how a column ends up with no reader.
 */

const harness = (t) => {
  const opened = openTestStore(t);
  const defs = createTools({
    store: opened.store,
    config: (key) => DEFAULTS[key],
    log: undefined,
    hostVersion: '0.2.2-rc.3',
  });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-archive', header: { cwd: opened.home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  };
  return { ...opened, byName, exec };
};

const seed = (store, scopes, title) =>
  store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title,
    body: '正文。',
  }).entry;

test('an archived entry leaves recall but stays readable', async (t) => {
  const { store, scopes, byName, exec } = harness(t);
  const entry = seed(store, scopes, '归档掉的记忆');

  const before = await byName.get('loci_recall').execute({ query: '归档掉的记忆' }, exec);
  assert.equal(before.groups.episode.length + before.groups.boundary.length, 1, 'visible to begin with');

  await byName.get('loci_revise').execute({ action: 'archive', id: entry.id, reason: '不再相关' }, exec);

  const after = await byName.get('loci_recall').execute({ query: '归档掉的记忆' }, exec);
  assert.equal(after.groups.episode.length + after.groups.boundary.length, 0, 'archived entries do not turn up');

  // Still readable by id: archiving is not hiding.
  const got = await byName.get('loci_get').execute({ id: entry.id }, exec);
  assert.equal(got.entry.id, entry.id);
  assert.ok(got.entry.archivedAt !== null && got.entry.archivedAt !== undefined, 'and it says it is archived');
});

test('unarchiving puts it back without touching its history', async (t) => {
  const { store, scopes, byName, exec } = harness(t);
  const entry = seed(store, scopes, '来回归档的记忆');
  const revisionBefore = entry.revision;

  await byName.get('loci_revise').execute({ action: 'archive', id: entry.id }, exec);
  await byName.get('loci_revise').execute({ action: 'unarchive', id: entry.id }, exec);

  const back = store.get(entry.id).entry;
  // Archiving changes whether a memory participates, not what it says — so it must not manufacture a revision.
  assert.equal(back.revision, revisionBefore, 'archiving is not a content change');
  assert.equal(back.archivedAt, null);

  const recalled = await byName.get('loci_recall').execute({ query: '来回归档的记忆' }, exec);
  assert.equal(recalled.groups.episode.length + recalled.groups.boundary.length, 1, 'and it is back in recall');
});

test('the panel can list what is archived', (t) => {
  const { store, scopes } = harness(t);
  const kept = seed(store, scopes, '留着的');
  const shelved = seed(store, scopes, '归档的');

  store.archive(shelved.id, true, { actor: 'panel' });

  const { entries, total } = store.archivedEntries();
  assert.equal(total, 1);
  assert.deepEqual(entries.map((entry) => entry.id), [shelved.id]);
  // And the unarchived one is not in the list.
  assert.ok(!entries.some((entry) => entry.id === kept.id));
});

test('an archived entry is still deleteable', (t) => {
  const { store, scopes } = harness(t);
  const entry = seed(store, scopes, '归档后再删');

  store.archive(entry.id, true, { actor: 'panel' });
  // Archiving and deleting are different answers, so one must not block the other.
  store.forget(entry.id, { mode: 'soft', reason: 'actually gone' });
  assert.equal(store.get(entry.id).entry.status, 'deleted');
  assert.equal(store.archivedEntries().total, 0, 'a deleted entry is not archived, it is gone');
});

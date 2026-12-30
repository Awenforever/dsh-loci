import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { search } from '../../src/host/store/search.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 252 (8.6.199) — editing an archived entry must not unarchive it, and archivedEntries must list current heads
 * once each rather than counting archived flags on superseded revisions.
 *
 * Observed on the 8.6.198 source: store.update() writes the new revision through #insertRevision, whose column list
 * does not include archived_at (the INSERT binds deleted_at to NULL and never sets archived_at). Superseding an
 * archived head (old row keeps archived_at) therefore left the new active head with archived_at NULL: the entry
 * silently returned to recall, `store.list({live:true})` included it, while `archivedEntries()` counted the old
 * revision's archived_at and returned the now-unarchived head. A second update of an archived entry and the
 * archivedEntries count over revisions exposed the same root.
 */
test('updating an archived entry keeps it archived, out of recall, and archivedEntries counts its head once', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active' };
  const written = store.write({
    ...base,
    title: '归档后的修改测试',
    body: '归档后的正文第一版。',
    situation: 's',
    attempt: 'a',
    outcome: 'o',
    next: 'n',
    evidence: { quote: 'q' },
  }).entry;
  const archivedAt = store.archive(written.id, true, { actor: 'panel', reason: 'set aside' }).archivedAt;
  assert.ok(Number.isFinite(archivedAt), 'fixture: archivedAt recorded');

  const updated = store.update(written.id, { body: '归档后的正文第二版。' }).entry;
  assert.equal(updated.archivedAt, archivedAt, 'an edit preserves the original archived_at');
  assert.equal(store.get(written.id).entry.archivedAt, archivedAt);
  const found = await search(store, { query: '归档后的正文', statuses: ['active'], scopeKeys: [scopes.workspace], limit: 10 });
  assert.equal(found.hits.some((hit) => hit.id === written.id), false, 'an edited archived entry stays out of recall');
  assert.equal(store.list({ scopeKeys: [scopes.workspace], live: true }).items.some((item) => item.id === written.id), false, 'not a live entry');

  const listed = store.archivedEntries({ scopeKeys: [scopes.workspace] });
  assert.equal(listed.total, 1, 'one archived entry, not one per revision');
  assert.equal(listed.entries.length, 1);
  assert.equal(listed.entries[0].id, written.id);
  assert.equal(listed.entries[0].archivedAt, archivedAt, 'the archived list returns an entry that is actually archived');

  // A second edit must not multiply the archived count either.
  store.update(written.id, { body: '归档后的正文第三版。' }).entry;
  assert.equal(store.get(written.id).entry.archivedAt, archivedAt);
  const again = store.archivedEntries({ scopeKeys: [scopes.workspace] });
  assert.equal(again.total, 1, 'still one archived head after another revision');
  assert.equal(again.entries.length, 1);

  // The model-facing revise path goes through the same update(); compressing an archived id must not resurrect it.
  const tools = createTools({ store, config: () => effectiveConfig({}), log: undefined });
  const revise = tools.find((tool) => tool.name === 'loci_revise');
  const exec = fakeExec('owner', home);
  const compressed = await revise.execute({ action: 'compress', id: written.id, content: '归档后的正文压缩版。' }, exec);
  assert.equal(compressed.entry.archivedAt, archivedAt, 'loci_revise on an archived id keeps it archived');
  const afterRevise = await search(store, { query: '归档后的正文', statuses: ['active'], scopeKeys: [scopes.workspace], limit: 10 });
  assert.equal(afterRevise.hits.some((hit) => hit.id === written.id), false, 'the revised archived entry is still not recalled');
  assert.equal(store.archivedEntries({ scopeKeys: [scopes.workspace] }).total, 1);

  // Explicit restore still works and makes it live again.
  store.archive(written.id, false, { actor: 'panel' });
  assert.equal(store.get(written.id).entry.archivedAt, null);
  assert.equal(store.archivedEntries({ scopeKeys: [scopes.workspace] }).total, 0);
  const restored = await search(store, { query: '归档后的正文', statuses: ['active'], scopeKeys: [scopes.workspace], limit: 10 });
  assert.ok(restored.hits.some((hit) => hit.id === written.id), 'a restored entry is recallable again');
  assert.ok(store.list({ scopeKeys: [scopes.workspace], live: true }).items.some((item) => item.id === written.id));
});

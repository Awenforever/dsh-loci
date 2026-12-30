import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 237 (8.6.186) — `archivedEntries` with an explicit scope filter must be closed when it resolves to no keys.
 *
 * Observed on the 8.6.185 source: `archivedEntries({ scopeKeys: [] })` built `scopeClause = ''` when the filtered
 * key list was empty, so it listed every archived entry in the store; `{ scopeKeys: [''] }` did the same. That is the
 * opposite of `quarantinedEntries` (which returns `{entries: [], total: 0}` for no keys) and of `stats`/`list`.
 * A surface that is allowed to read no scopes must not receive other scopes' archived titles.
 */

const entry = (fields, title) => ({
  ...fields,
  class: 'episode',
  title,
  body: `${title} body`,
  evidence: `evidence for ${title}`,
  trustSource: 'user',
  status: 'active',
});

test('archivedEntries: explicit empty or invalid scopeKeys lists nothing; omitted scopeKeys keeps the admin whole-store view', (t) => {
  const { store, scopes } = openTestStore(t);
  const ws = store.write(entry(workspaceFields(scopes), 'workspace archived'));
  const sessionFields = { scope: 'session', scopeKey: scopes.session, scopeLabel: scopes.labels.session };
  const ss = store.write(entry(sessionFields, 'session archived'));
  store.archive(ws.entry.id, true, { actor: 'tool', reason: 'r237 test' });
  store.archive(ss.entry.id, true, { actor: 'tool', reason: 'r237 test' });

  assert.equal(store.archivedEntries().total, 2, 'omitted scopeKeys is the whole-store admin view');
  const workspace = store.archivedEntries({ scopeKeys: [scopes.workspace] });
  assert.equal(workspace.total, 1);
  assert.deepEqual(workspace.entries.map((row) => row.id), [ws.entry.id]);

  const empty = store.archivedEntries({ scopeKeys: [] });
  assert.equal(empty.total, 0, 'explicit [] means no readable scopes');
  assert.deepEqual(empty.entries, []);
  const invalid = store.archivedEntries({ scopeKeys: [''] });
  assert.equal(invalid.total, 0, 'a scope filter with only invalid/empty keys lists nothing');
  assert.deepEqual(invalid.entries, []);
});

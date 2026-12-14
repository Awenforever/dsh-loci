import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * The section renders one pinned rule twice on purpose: once under "Rules
 * (verified, must follow)" and again as an index line. The renderer reports
 * both occurrences so a reader can see where each line came from, but an
 * injection is a set of entries: counting the same entry twice inflates both
 * `inject_count` and the clock, and the per-entry counters exist precisely to
 * be trustworthy.
 */
test('a rule rendered in two blocks counts as one injected entry', (t) => {
  const { store, paths, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const written = store.write({
    ...fields,
    class: 'boundary',
    trustSource: 'user',
    title: 'Deploy only after a canary step',
    body: 'One host group first; the full rollout waits for ten healthy minutes.',
    pinned: true,
  });
  const id = written.entry.id;
  assert.ok(id);

  store.recordInjection({
    sessionId: 'sess-dedupe',
    scopeKey: fields.scopeKey,
    bytes: 120,
    listed: 1,
    hidden: 0,
    ids: [id, id],
  });

  const usage = store.db.prepare('SELECT inject_count FROM memory_usage WHERE id = ?').get(id);
  assert.equal(Number(usage.inject_count), 1, 'one request, one injection count');

  // `inject` lines are flushed on a timer, not synchronously; read them after a flush.
  store.audit.flush();
  const lines = readFileSync(paths.audit, 'utf8').trim().split('\n');
  const last = JSON.parse(lines[lines.length - 1]);
  assert.equal(last.event, 'inject');
  assert.deepEqual(last.ids, [id], 'the audit line names the entry once');
});

test('distinct entries are still counted separately', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const first = store.write({ ...fields, class: 'boundary', trustSource: 'user', title: 'First rule', body: 'One.' }).entry.id;
  const second = store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'Second fact', body: 'Two.' }).entry.id;

  store.recordInjection({ sessionId: 'sess-two', scopeKey: fields.scopeKey, bytes: 80, listed: 2, hidden: 0, ids: [first, second] });

  const counts = store.db
    .prepare('SELECT id, inject_count FROM memory_usage WHERE id IN (?, ?) ORDER BY id')
    .all(first, second);
  assert.equal(counts.length, 2);
  for (const row of counts) assert.equal(Number(row.inject_count), 1);
});

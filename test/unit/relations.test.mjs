import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * The relation graph is gone; supersession is the relation that remains.
 *
 * `memory_edge` held `conflicts` and `extends` plus a duplicate copy of supersession. Nothing could write the first two —
 * `loci_record` and `loci_revise` never passed a relations argument — and the third was already in the `supersedes`
 * column, so the table described a capability the product did not have. What records a relation now is that column.
 */

test('a revision records what it replaced, in the column readers use', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: '回滚窗口 45 分钟',
    body: '数据库例外 30 分钟。',
  }).entry;

  const second = store.update(first.id, {
    expectedRevision: first.revision,
    title: '回滚窗口 45 分钟',
    body: '数据库例外改为 20 分钟。',
  }).entry;

  assert.equal(Number(second.revision), 2);
  const head = store.get(second.id).entry;
  assert.equal(head.supersedes, `${first.id}@1`, 'the second revision names the first, with no edge table involved');
});

test('the old revision is kept and marked superseded, not deleted', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: '一条会被替代的记忆',
    body: '旧内容。',
  }).entry;
  store.update(first.id, {
    expectedRevision: first.revision,
    title: '一条会被替代的记忆',
    body: '新内容。',
  });

  const history = store.get(first.id).history;
  assert.equal(history.length, 2, 'both revisions survive');
  assert.equal(history[0].status, 'superseded', 'the replaced revision is marked, not removed');
  assert.equal(store.get(first.id).entry.body, '新内容。', 'the head carries the new text');
  // The head's trust grade is deliberately not asserted: it is the v1 rule that an edit re-opens verification, and that
  // rule is on its way out (docs/STATUS-SPLIT-NOTES.md). A test that pinned it would have to be rewritten twice.
  //
  // `history` rows also omit `body` on purpose — a past revision is addressed by its text in `loci_get --history`, not
  // returned whole, so this asserts on the head rather than on the row.
});

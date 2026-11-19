import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * A merge is one transaction.
 *
 * It used to commit three times: `update()` committed the target's new revision, a bare UPDATE touched the usage
 * counters outside any transaction, and a third transaction superseded the sources. A failure between them left a
 * half-merged store — the target already rewritten while the sources were still live and injectable — which duplicates
 * instead of consolidating, and cannot be undone without hand repair.
 *
 * The test forces the failure where it used to land worst: after the target has been written, while the sources are
 * being superseded.
 */

const seed = (store, scopes, title) =>
  store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title,
    body: `${title} 的正文。`,
  }).entry;

test('a failure while superseding the sources leaves nothing half-done', (t) => {
  const { store, scopes } = openTestStore(t);
  const target = seed(store, scopes, '目标条目');
  const source = seed(store, scopes, '来源条目');

  // Fail at the last write of the merge, after the target revision exists and the usage counters have been touched.
  store.db.exec(`
    CREATE TRIGGER refuse_supersede BEFORE UPDATE ON memory
    WHEN NEW.status = 'superseded' AND OLD.id = '${source.id}'
    BEGIN SELECT RAISE(ABORT, 'forced failure while superseding'); END;
  `);

  assert.throws(
    () => store.merge({ targetId: target.id, sourceIds: [source.id] }),
    /forced failure while superseding/,
  );

  store.db.exec('DROP TRIGGER refuse_supersede');

  // Everything must be as it was before the attempt.
  const afterTarget = store.get(target.id).entry;
  const afterSource = store.get(source.id).entry;
  assert.equal(afterTarget.revision, target.revision, 'the target must not gain a revision from a failed merge');
  assert.equal(afterTarget.title, '目标条目');
  assert.equal(afterSource.status, 'verified', 'the source must still be live, not half-superseded');
  assert.equal(afterSource.supersededBy, null);

  const revisions = store.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE id = ?').get(target.id).n;
  assert.equal(Number(revisions), 1, 'the failed attempt must not leave an extra revision row');
});

test('a merge that fails can be retried once the obstacle is gone', (t) => {
  const { store, scopes } = openTestStore(t);
  const target = seed(store, scopes, '目标条目');
  const source = seed(store, scopes, '来源条目');

  store.db.exec(`
    CREATE TRIGGER refuse_supersede BEFORE UPDATE ON memory
    WHEN NEW.status = 'superseded' AND OLD.id = '${source.id}'
    BEGIN SELECT RAISE(ABORT, 'forced failure while superseding'); END;
  `);
  assert.throws(() => store.merge({ targetId: target.id, sourceIds: [source.id] }));
  store.db.exec('DROP TRIGGER refuse_supersede');

  // A rollback that left the connection in a half-transaction would make this second attempt fail differently.
  const merged = store.merge({ targetId: target.id, sourceIds: [source.id] });
  assert.ok(merged.entry.revision > target.revision);
  assert.equal(store.get(source.id).entry.status, 'superseded');
});

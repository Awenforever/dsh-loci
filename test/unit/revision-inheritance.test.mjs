import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * A revision is the same memory in a new form, not a new memory.
 *
 * The failure this file guards against is quiet: rewriting an entry so it reads better can make it *harder to find*
 * and *less influential*, because text search only matches the current wording and usage counters start at zero for
 * a new row. Both losses would show up as "the memory system got worse after a cleanup" months later, with nothing
 * in the data pointing at the cause.
 */

function writeOnce(store, scopes, overrides = {}) {
  return store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: '回滚窗口 30 分钟',
    body: '超过 30 分钟必须人工决策。',
    ...overrides,
  }).entry;
}

test('a revision keeps the previous title as an alias, so the old wording still finds it', async (t) => {
  const { store, scopes } = openTestStore(t);
  const first = writeOnce(store, scopes);

  // Rewrite it so the words a reader remembers no longer appear anywhere in the text.
  store.update(first.id, {
    title: '数据库变更的回滚时限',
    body: '涉及数据库的变更，时限按人工评审处理。',
    revisionReason: 'clearer title',
  });

  const revised = store.get(first.id).entry;
  assert.equal(revised.revision, 2);
  // Aliases are stored normalised (spaces stripped) because that is the form search matches against.
  assert.ok(
    revised.aliases.some((alias) => alias.replace(/\s/g, '') === '回滚窗口30分钟'),
    `the old title should survive as an alias, got ${JSON.stringify(revised.aliases)}`,
  );

  // The point of the alias: the words of the version the reader saw must remain searchable.
  //
  // This checks the index rather than running a query. A query test would also depend on the ranking planner, and
  // when it failed there would be two candidate causes — the alias was not indexed, or the plan did not match — and
  // the more interesting one would hide behind the other.
  const indexed = store.db
    .prepare(
      `SELECT f.tokens FROM memory_fts f
         JOIN memory m ON m.ord = f.rowid
        WHERE m.id = ? AND m.revision = 2`,
    )
    .get(first.id);
  assert.ok(indexed !== undefined, 'the revision should have a full-text row');
  const tokens = String(indexed.tokens);
  for (const gram of ['回滚', '窗口', '分钟']) {
    assert.ok(tokens.includes(gram), `the old title's "${gram}" must stay in the index, tokens were: ${tokens}`);
  }
});

test('a revision records where it came from and why', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = writeOnce(store, scopes);

  store.update(first.id, {
    body: '超过 45 分钟必须人工决策。',
    revisionReason: 'the window changed to 45 minutes',
  });

  const revised = store.get(first.id).entry;
  assert.equal(revised.lineage.derivesFrom, `memory:${first.id}@1`);
  assert.equal(revised.lineage.reason, 'the window changed to 45 minutes');
});

test('a revision does not make the knowledge younger', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = writeOnce(store, scopes);
  const born = store.get(first.id).entry.muBorn;

  store.update(first.id, { body: '超过 45 分钟必须人工决策。', revisionReason: 'changed' });

  const revised = store.get(first.id).entry;
  // Rewriting an entry does not renew the experience behind it. If `muBorn` moved forward on every revision, an
  // entry could be kept forever by rephrasing it and the axis would stop meaning anything.
  assert.equal(revised.muBorn, born, 'the birth reading belongs to the knowledge, not to the wording');
});

test('rewriting counts as looking at it, so drift returns to zero', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = writeOnce(store, scopes);

  // Move the clock forward the way it actually moves — by writing something new — and leave the first entry behind.
  writeOnce(store, scopes, { title: '回滚窗口 45 分钟', body: '回滚窗口改为 45 分钟。' });
  const before = store.get(first.id).entry;
  assert.ok(
    store.muNow() - before.muProcessed > 0,
    `the entry should have drifted before the revision, got ${store.muNow() - before.muProcessed}`,
  );

  store.update(first.id, { body: '超过 45 分钟必须人工决策。', revisionReason: 'changed' });

  const revised = store.get(first.id).entry;
  // The entry was looked at, so it starts a fresh interval. This is what lets `revise --action keep` be a real
  // answer: looking is the work, even when nothing changes.
  assert.ok(
    store.muNow() - revised.muProcessed < 1,
    `drift should be back to zero after a revision, got ${store.muNow() - revised.muProcessed}`,
  );
});

test('class-specific fields survive a revision that does not restate them', (t) => {
  const { store, scopes } = openTestStore(t);
  const procedure = store.write({
    ...workspaceFields(scopes),
    class: 'procedure',
    class: 'procedure',
    trustSource: 'user',
    title: 'take a real screenshot',
    body: 'Use the CDP driver.',
    goal: 'capture the running UI',
    outcomeKey: 'a png of the live window',
    steps: ['read the key', 'sign a cookie', 'open the page', 'capture'],
    verifyCmd: 'node scripts/diag/dsh-ui-shot.mjs',
  }).entry;

  // An edit for clarity must not quietly turn the procedure back into an unstructured note.
  store.update(procedure.id, { body: 'Use the CDP driver with an ephemeral port.', revisionReason: 'clarity' });

  const revised = store.get(procedure.id).entry;
  assert.equal(revised.class, 'procedure');
  assert.equal(revised.goal, 'capture the running UI');
  assert.equal(revised.outcomeKey, 'a png of the live window');
  assert.deepEqual(revised.steps, ['read the key', 'sign a cookie', 'open the page', 'capture']);
  assert.equal(revised.verifyCmd, 'node scripts/diag/dsh-ui-shot.mjs');
});

test('a boundary keeps its strength and exceptions across a revision', (t) => {
  const { store, scopes } = openTestStore(t);
  const boundary = store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    class: 'boundary',
    trustSource: 'user',
    title: 'never overwrite node_modules',
    body: 'Install through the plugin manager instead.',
    strength: 'soft',
    exceptions: ['hotfix for a broken install'],
  }).entry;

  store.update(boundary.id, { body: 'Install through the plugin manager or the dsh CLI.', revisionReason: 'wording' });

  const revised = store.get(boundary.id).entry;
  assert.equal(revised.class, 'boundary');
  // A revision that defaulted `strength` back to 'hard' would silently tighten every boundary anyone edited.
  assert.equal(revised.strength, 'soft');
  assert.deepEqual(revised.exceptions, ['hotfix for a broken install']);
});

test('usage history is not reset by a revision', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = writeOnce(store, scopes);

  store.db.prepare('UPDATE memory_usage SET inject_count = 7, read_count = 3 WHERE id = ?').run(first.id);
  store.update(first.id, { body: '超过 45 分钟必须人工决策。', revisionReason: 'changed' });

  const row = store.db.prepare('SELECT inject_count, read_count FROM memory_usage WHERE id = ?').get(first.id);
  // Usage is keyed by id and shared across revisions on purpose: an entry that has been injected seven times is
  // still the entry that has been injected seven times after somebody fixes its wording.
  assert.equal(Number(row.inject_count), 7);
  assert.equal(Number(row.read_count), 3);
});

test('the previous revision is kept, not deleted', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = writeOnce(store, scopes);
  store.update(first.id, { body: '超过 45 分钟必须人工决策。', revisionReason: 'changed' });

  const revisions = store.db
    .prepare('SELECT revision, status, superseded_by FROM memory WHERE id = ? ORDER BY revision')
    .all(first.id);
  assert.equal(revisions.length, 2, 'both revisions should be readable');
  assert.equal(revisions[0].status, 'superseded');
  assert.equal(revisions[0].superseded_by, `${first.id}@2`);
  // The new text has not been verified by anyone, and trust is bound to the exact words that were verified — so an
  // edit re-opens verification rather than inheriting the previous verdict. This is v1 behaviour and it is right:
  // a revision is new wording, and nobody has vouched for it yet.
  assert.equal(revisions[1].status, 'active');
});

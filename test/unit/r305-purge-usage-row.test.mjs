import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIRM_ALL } from '../../src/host/store/store.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 305 (8.6.250) — a purge removes the entry's memory_usage row too.
 *
 * forget(mode:'purge') deleted the memory rows, memory_head, memory_fts, memory_entity, embedding and
 * memory_absence, but never memory_usage. memory_usage is keyed by id alone, so the purged entry left an orphan row;
 * writing a new entry afterwards with the same caller-supplied id found that row through #anchorEntrance's upsert,
 * which preserves inject_count/read_count/hit/last_* and mu_active — the brand-new entry reported the purged one's usage
 * and use stamp. Observed before the fix (temporary Store probe): after recordRead + recordInjection + recordRecall on
 * an entry whose usage was {inject_count 1, read_count 1, hit 1, last_injected_at 1800000005000, last_read_at
 * 1800000005000, mu_active 0.6971431858852913}, forget({mode:'purge', confirm:id}) left memory/head/fts at 0 but
 * memory_usage 1 (orphans 1). Re-writing with the same id (created true, revision 1, muBorn 1.3902903664452366) kept
 * inject_count 1 / read_count 1 / hit 1 / last_* 1800000005000 / mu_active 0.6971431858852913; muPositions reported
 * sinceActive 0.6931471805599453, injections 1, reads 1, hit 1 and usageReport showed injections 1 / reads 1 / hit 1.
 * forgetAll({mode:'purge'}) left 3 memory_usage rows for 0 memory rows (orphans 3).
 *
 * Fix (comment notes 8.6.250 / round 305; only src/host/store/store.js changed): the purge branch also runs
 * DELETE FROM memory_usage WHERE id = ? inside the purge transaction. Soft delete and restore still keep the row (the
 * entry still exists); only a purge removes it.
 */
function write(store, fields, title, body, extra = {}) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body, ...extra }).entry;
}

function usage(store, id) {
  return store.db.prepare('SELECT inject_count, read_count, hit, last_injected_at, last_read_at, mu_touched, mu_active, mu_base, p_base FROM memory_usage WHERE id = ?').get(id);
}

function orphans(store) {
  return Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_usage u WHERE NOT EXISTS (SELECT 1 FROM memory m WHERE m.id = u.id)').get().n);
}

function rows(store, table) {
  return Number(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n);
}

test('r305: soft delete and restore keep the usage row, while purge deletes it with the entry', (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const fields = workspaceFields(scopes);
  const entry = write(store, fields, 'r305 purge target', 'r305 purge target body');
  store.recordRead(entry.id);
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: [entry.id] });
  store.recordRecall({ sessionId: 'r305', query: 'x', total: 1, returned: 1, tookMs: 1, channels: ['lexical'], hits: [entry.id] });
  assert.deepEqual({ inject_count: usage(store, entry.id).inject_count, read_count: usage(store, entry.id).read_count, hit: usage(store, entry.id).hit }, { inject_count: 1, read_count: 1, hit: 1 });
  assert.equal(orphans(store), 0);

  store.forget(entry.id, { mode: 'soft', actor: 'panel' });
  assert.ok(usage(store, entry.id) !== undefined, 'soft delete keeps the entry and its usage row');
  store.forget(entry.id, { mode: 'restore', actor: 'panel' });
  assert.ok(usage(store, entry.id) !== undefined, 'restore keeps the usage row');
  assert.equal(orphans(store), 0);

  store.forget(entry.id, { mode: 'purge', confirm: entry.id, actor: 'panel' });
  assert.equal(rows(store, 'memory'), 0);
  assert.equal(rows(store, 'memory_head'), 0);
  assert.equal(usage(store, entry.id), undefined, 'purge removes the use telemetry row');
  assert.equal(rows(store, 'memory_usage'), 0);
  assert.equal(orphans(store), 0, 'no orphan usage row is left behind');
});

test('r305: an entry re-written with the same id after a purge starts with fresh usage and no sinceActive', (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const fields = workspaceFields(scopes);
  const entry = write(store, fields, 'r305 reborn original', 'r305 reborn original body');
  store.recordRead(entry.id);
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: [entry.id] });
  store.recordRecall({ sessionId: 'r305', query: 'x', total: 1, returned: 1, tookMs: 1, channels: ['lexical'], hits: [entry.id] });
  store.forget(entry.id, { mode: 'purge', confirm: entry.id, actor: 'panel' });

  const reborn = store.write({ ...fields, id: entry.id, class: 'episode', trustSource: 'tool', status: 'active', title: 'r305 reborn entry', body: 'r305 reborn entry body' });
  assert.equal(reborn.created, true, 'the same id can be written again after a purge');
  assert.equal(reborn.entry.revision, 1);
  const fresh = usage(store, entry.id);
  assert.notEqual(fresh, undefined, 'the new entry gets its own usage row');
  assert.deepEqual(
    { inject_count: fresh.inject_count, read_count: fresh.read_count, hit: fresh.hit, last_injected_at: fresh.last_injected_at, last_read_at: fresh.last_read_at, mu_active: fresh.mu_active },
    { inject_count: 0, read_count: 0, hit: 0, last_injected_at: null, last_read_at: null, mu_active: null },
    'the new entry inherits none of the purged entry\'s usage counters, instants or use stamp',
  );
  assert.equal(fresh.p_base, 400, 'the new entry is anchored at the entrance');
  assert.equal(fresh.mu_base, reborn.entry.muBorn);
  assert.equal(fresh.mu_touched, reborn.entry.muBorn);
  const report = store.usageReport({ scopeKeys: [fields.scopeKey] }).find((row) => row.id === entry.id);
  assert.deepEqual({ injections: report.injections, reads: report.reads, hit: report.hit, lastInjectedAt: report.lastInjectedAt, lastReadAt: report.lastReadAt }, { injections: 0, reads: 0, hit: 0, lastInjectedAt: null, lastReadAt: null });
  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((row) => row.id === entry.id);
  assert.equal(pos.sinceActive, null, 'the new entry has never been used');
  assert.equal(pos.injections, 0);
  assert.equal(pos.reads, 0);
  assert.equal(pos.hit, 0);
  assert.equal(pos.p, 400);

  store.recordRead(entry.id);
  assert.equal(usage(store, entry.id).read_count, 1, 'usage starts counting from zero for the new entry');
  assert.equal(usage(store, entry.id).inject_count, 0);
  assert.equal(usage(store, entry.id).hit, 0);
});

test('r305: forgetAll purge removes the usage rows of every purged entry, including a merged-away source', (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r305 all target', 'r305 all target body');
  const source = write(store, fields, 'r305 all source', 'r305 all source body');
  store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r305 merge' });
  const other = write(store, fields, 'r305 all other', 'r305 all other body');
  store.recordRead(target.id);
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: [target.id, other.id] });
  store.recordRecall({ sessionId: 'r305', query: 'x', total: 2, returned: 2, tookMs: 1, channels: ['lexical'], hits: [target.id, other.id] });
  assert.equal(rows(store, 'memory_usage'), 3);
  const result = store.forgetAll({ confirm: CONFIRM_ALL, mode: 'purge', actor: 'panel' });
  assert.equal(result.count, 3, 'the merged-away source chain is purged too');
  assert.equal(rows(store, 'memory'), 0);
  assert.equal(rows(store, 'memory_head'), 0);
  assert.equal(rows(store, 'memory_usage'), 0, 'no usage row outlives its entry');
  assert.equal(orphans(store), 0);
});

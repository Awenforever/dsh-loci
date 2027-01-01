import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 304 (8.6.249) — merge aggregates the use stamp mu_active with the other usage fields.
 *
 * On 8.6.248 merge()'s usage UPDATE aggregated inject_count/read_count/hit (max) and last_injected_at/last_read_at
 * (MAX over the parents) but not mu_active. A temporary Store probe showed: target never used (mu_active null,
 * inject_count 0, read_count 0) and source read + injected (mu_active 1.1169970314455555, inject_count 1,
 * read_count 1, last_injected_at = last_read_at = 1800000000000); after merge({targetId, sourceIds:[source]}) the
 * target's usage row held inject_count 1 / read_count 1 / last_injected_at 1800000000000 / last_read_at 1800000000000
 * but mu_active null, so muPositions() reported sinceActive null ("never used") while usageReport showed
 * injections 1 / reads 1 / lastReadAt 1800000000000. When the target had been used earlier than a source, mu_active
 * stayed the target's older reading instead of the most recent parent use.
 *
 * Fix (comment notes 8.6.249 / round 304; only src/host/store/store.js changed): the usage aggregation also sets
 * mu_active = (SELECT MAX(mu_active) FROM memory_usage WHERE id IN (parents)). SQLite MAX ignores NULLs, so all-NULL
 * parents keep NULL and merging never invents a use.
 */
function write(store, fields, title, body) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body }).entry;
}

function usage(store, id) {
  return store.db.prepare('SELECT inject_count, read_count, hit, last_injected_at, last_read_at, mu_touched, mu_active FROM memory_usage WHERE id = ?').get(id);
}

function sinceActive(store, id, key) {
  return store.muPositions({ scopeKeys: [key] }).entries.find((e) => e.id === id)?.sinceActive;
}

test('r304: a merged entry inherits the most recent parent use stamp (mu_active) along with the usage counters', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r304 merge target', 'r304 merge target body');
  const source = write(store, fields, 'r304 merge source', 'r304 merge source body');
  store.recordRead(source.id);
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: [source.id] });
  const sourceUsage = usage(store, source.id);
  assert.ok(sourceUsage.mu_active !== null, 'the source has a use stamp');
  assert.equal(usage(store, target.id).mu_active, null, 'the target has never been used');
  const merged = store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r304 merge', body: 'r304 merged body' }).entry;
  const mergedUsage = usage(store, target.id);
  assert.equal(mergedUsage.inject_count, 1, 'exposure is still the maximum over the parents');
  assert.equal(mergedUsage.read_count, 1);
  assert.equal(mergedUsage.mu_active, sourceUsage.mu_active, 'the use stamp is the most recent parent use');
  assert.equal(mergedUsage.last_injected_at, sourceUsage.last_injected_at);
  assert.equal(mergedUsage.last_read_at, sourceUsage.last_read_at);
  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((e) => e.id === target.id);
  assert.notEqual(pos.sinceActive, null, 'the merged entry has been used (its parent was)');
  assert.ok(Math.abs(pos.sinceActive - (store.muNow() - sourceUsage.mu_active)) < 1e-9, 'sinceActive is measured from the inherited use stamp');
  assert.equal(store.get(source.id).entry.status, 'superseded');
  assert.equal(merged.muProcessed, store.muNow());
});

test('r304: when the target was used earlier than a source, merge keeps the later parent stamp', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r304 early target', 'r304 early target body');
  store.recordRead(target.id);
  const early = usage(store, target.id).mu_active;
  const source = write(store, fields, 'r304 later source', 'r304 later source body');
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: [source.id] });
  const later = usage(store, source.id).mu_active;
  assert.ok(later > early, 'the source was used later');
  store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r304 merge two', body: 'r304 merged two body' });
  const mergedUsage = usage(store, target.id);
  assert.equal(mergedUsage.mu_active, later, 'the merged entry carries the most recent parent use stamp');
  assert.equal(mergedUsage.read_count, 1);
  assert.equal(mergedUsage.inject_count, 1);
  assert.equal(sinceActive(store, target.id, fields.scopeKey), store.muNow() - later);
});

test('r304: merging entries that were never used keeps mu_active null (no invented use), while a hit-only parent also adds no use stamp', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const a = write(store, fields, 'r304 unused target', 'r304 unused target body');
  const b = write(store, fields, 'r304 unused source', 'r304 unused source body');
  store.merge({ targetId: a.id, sourceIds: [b.id], reason: 'r304 merge unused', body: 'r304 merged unused body' });
  assert.equal(usage(store, a.id).mu_active, null, 'merging two never-used entries invents no use');
  assert.equal(sinceActive(store, a.id, fields.scopeKey), null);

  const c = write(store, fields, 'r304 hit target', 'r304 hit target body');
  const d = write(store, fields, 'r304 hit source', 'r304 hit source body');
  store.recordRecall({ sessionId: 'r304', query: 'x', total: 1, returned: 1, tookMs: 1, channels: ['lexical'], hits: [d.id] });
  assert.equal(usage(store, d.id).hit, 1);
  assert.equal(usage(store, d.id).mu_active, null, 'a summary hit is not a use stamp');
  store.merge({ targetId: c.id, sourceIds: [d.id], reason: 'r304 merge hit', body: 'r304 merged hit body' });
  assert.equal(usage(store, c.id).hit, 1, 'the hit counter is still aggregated');
  assert.equal(usage(store, c.id).mu_active, null, 'a hit-only parent does not become a use stamp');
});

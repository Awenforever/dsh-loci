import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { MU_USE_WEIGHT } from '../../src/host/store/mu.js';

/**
 * Round 302 (8.6.247) — use telemetry ignores ids that name no memory row.
 *
 * On 8.6.246 recordRead() advanced μ and inserted a memory_usage row for any non-empty id, recordInjection() advanced
 * μ by the requested id count and inserted a row per requested id, and recordRecall() inserted a usage row per hit id.
 * A temporary Store probe showed on a fresh store: recordRead('m_does_not_exist') moved μ 0.6931471805599453 ->
 * 0.6951451832226183 (+0.0019980026626730263 = log(1 + MU_USE_WEIGHT)), appended a read μ event with use 1, and
 * created memory_usage {read_count:1, mu_touched:0.6951451832226183, p_base:0, mu_base:0.6951451832226183,
 * mu_active:0.6951451832226183}; recordInjection({ids:['m_inject_unknown']}) moved μ by the same +0.001998... and
 * created {inject_count:1, p_base:0, mu_base:0.6971431858852913}; recordRecall({hits:['m_recall_unknown']}) created
 * {hit:1}; the three unknown ids left 3 orphan memory_usage rows (no matching memory row) and moved the clock for a
 * read/injection that never happened.
 *
 * Fix (comments note 8.6.247 / round 302; only src/host/store/store.js changed): telemetry paths filter to ids that
 * exist in the memory table before any clock advance or usage upsert; existing rows (including archived and
 * soft-deleted heads) keep counting as before, and unknown ids remain harmless no-ops.
 */
function write(store, fields, title, body) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body }).entry;
}

function usage(store, id) {
  return store.db.prepare('SELECT inject_count, read_count, hit, mu_touched, p_base, mu_base, mu_active FROM memory_usage WHERE id = ?').get(id);
}

function orphanCount(store) {
  return Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_usage u WHERE NOT EXISTS (SELECT 1 FROM memory m WHERE m.id = u.id)').get().n);
}

test('r302: recordRead ignores an id that names no memory row (no clock movement, no orphan row)', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const real = write(store, fields, 'r302 read real', 'r302 read real body');
  const mu0 = store.muNow();
  const trail0 = store.muTrail(100).length;
  assert.doesNotThrow(() => store.recordRead('m_does_not_exist'));
  assert.doesNotThrow(() => store.recordRead(undefined));
  assert.equal(store.muNow(), mu0, 'an unknown read does not move the clock');
  assert.equal(store.muTrail(100).length, trail0, 'an unknown read writes no mu event');
  assert.equal(usage(store, 'm_does_not_exist'), undefined, 'an unknown read inserts no usage row');
  assert.equal(orphanCount(store), 0);

  const muBefore = store.muNow();
  store.recordRead(real.id);
  assert.ok(store.muNow() > muBefore, 'a real read still advances μ');
  assert.equal(usage(store, real.id).read_count, 1, 'a real read still increments read_count');
  assert.equal(store.muTrail(100).slice(-1)[0].reason, 'read');
  assert.equal(store.muTrail(100).slice(-1)[0].use, 1);
  assert.equal(orphanCount(store), 0);
});

test('r302: recordInjection counts only existing ids and advances μ by those alone', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const real = write(store, fields, 'r302 inject real', 'r302 inject real body');
  const mu0 = store.muNow();
  store.recordInjection({ bytes: 10, listed: 2, hidden: 0, ids: ['m_missing_for_inject', real.id] });
  const mu1 = store.muNow();
  assert.ok(Math.abs(mu1 - mu0 - Math.log(1 + MU_USE_WEIGHT)) < 1e-12, `only the existing id counts as use, got delta ${mu1 - mu0}`);
  assert.equal(usage(store, real.id).inject_count, 1);
  assert.equal(usage(store, 'm_missing_for_inject'), undefined, 'an unknown injection id inserts no usage row');
  assert.equal(store.muTrail(100).slice(-1)[0].use, 1, 'the trail counts one use, not two');
  assert.equal(orphanCount(store), 0);

  const mu2 = store.muNow();
  const trail2 = store.muTrail(100).length;
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: ['m_only_missing'] });
  assert.equal(store.muNow(), mu2, 'an injection with only unknown ids moves nothing');
  assert.equal(store.muTrail(100).length, trail2);
  assert.equal(usage(store, 'm_only_missing'), undefined);
  assert.equal(orphanCount(store), 0);
});

test('r302: recordRecall counts only hits that exist and never creates orphan usage rows', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const real = write(store, fields, 'r302 recall real', 'r302 recall real body');
  const mu0 = store.muNow();
  store.recordRecall({ sessionId: 'r302', query: 'x', total: 2, returned: 2, tookMs: 1, channels: ['lexical'], hits: [real.id, 'm_missing_for_recall'] });
  assert.equal(store.muNow(), mu0, 'recording recall hits does not move μ');
  assert.equal(usage(store, real.id).hit, 1);
  assert.equal(usage(store, 'm_missing_for_recall'), undefined);
  assert.equal(orphanCount(store), 0);

  store.recordRecall({ sessionId: 'r302', query: 'x', total: 1, returned: 1, tookMs: 1, channels: ['lexical'], hits: ['m_only_missing'] });
  assert.equal(usage(store, 'm_only_missing'), undefined);
  assert.equal(orphanCount(store), 0);
});

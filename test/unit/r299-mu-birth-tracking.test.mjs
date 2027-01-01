import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { runDoctor } from '../../src/host/doctor.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 299 (8.6.244) — a freshly written entry (single write or bulk/import writeMany) starts with both μ readings
 * at its birth μ and has a memory_usage anchor at the entrance.
 *
 * Observed on the 8.6.243 source (temporary Store probe):
 *   - `Store.write()` passed `muProducedNow: true`, but `#insertRevision` never read that flag. The row was inserted
 *     with mu_born / mu_processed NULL, write() then updated only mu_born, so mu_processed stayed NULL: the entry
 *     carried muBorn 0.693… but muProcessed null, and doctor's drift row said "1 unanchored" (0 fresh/aging/stale).
 *   - `Store.writeMany()` (used by Markdown import and bulk/benchmark seeding) updated neither mu_born nor
 *     mu_processed, inserted no memory_usage row, and did not move the μ clock at all. After a two-entry batch:
 *     muNow unchanged (delta 0), both rows mu_born/mu_processed NULL, no memory_usage rows, muPositions reported
 *     tracked=false / region 'unknown' / p=null for both, spaceShape untracked 2 and unknown 2, doctor drift
 *     "3 unanchored".
 *
 * Fix (comments note 8.6.244 / round 299; only src/host/store/store.js changed; no schema/threshold/weight/tool-rule/
 * tool-schema/storage-format/live-config change): `#stampBirthMu(id, mu)` sets mu_born = mu_processed = mu and upserts
 * the entrance anchor (p_base = entranceDepth, mu_base = mu, mu_touched = mu); write() calls it (and the dead
 * `muProducedNow` field is gone); writeMany() sums each entry's novelty against the live corpus and advances μ once
 * per batch with `{ add: ids.length, accretion: sum, reason: 'import' }` — delta = log(1 + Σ novelty), so a large
 * import is one log-shaped growth event, not one log increment per row — then stamps every row with that μ.
 */
const doctorRow = (store, paths, name) =>
  runDoctor({ store, paths, config: (k) => DEFAULTS[k], engines: undefined, hostVersion: undefined, pluginVersion: '1.0.0' }).checks.find((c) => c.name === name);

test('r299: Store.write stamps mu_processed = mu_born, anchors at the entrance, and doctor sees no unanchored entry', (t) => {
  const { store, scopes, paths } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const entry = store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'r299 seed', body: 'alpha beta gamma' }).entry;
  assert.equal(typeof entry.muBorn, 'number');
  assert.equal(entry.muProcessed, entry.muBorn, 'a fresh write has already been processed at birth');
  assert.equal(entry.muProcessed, store.muNow());
  const row = store.db.prepare('SELECT mu_born, mu_processed FROM memory WHERE id = ?').get(entry.id);
  assert.equal(row.mu_processed, row.mu_born);
  const usage = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(entry.id);
  assert.ok(usage, 'write creates a memory_usage anchor');
  assert.equal(usage.mu_touched, entry.muBorn);
  assert.equal(usage.p_base, 400);
  assert.equal(usage.mu_base, entry.muBorn);
  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] });
  const item = pos.entries.find((e) => e.id === entry.id);
  assert.equal(item.tracked, true);
  assert.equal(item.region, 'entrance');
  assert.equal(item.p, 400);
  assert.equal(pos.untracked, 0);
  const drift = doctorRow(store, paths, 'drift');
  assert.ok(drift.detail.startsWith('1 fresh / 0 aging / 0 stale'), drift.detail);
  assert.equal(drift.detail.includes('unanchored'), false);
});

test('r299: Store.writeMany stamps every row and advances mu once by the summed novelty', (t) => {
  const { store, scopes, paths } = openTestStore(t);
  const fields = workspaceFields(scopes);
  store.write({ ...fields, class: 'episode', trustSource: 'user', title: '天', body: '地' });
  const before = store.muNow();
  const trailBefore = store.muTrail(10).length;
  const ids = store.writeMany(
    [
      { ...fields, class: 'episode', trustSource: 'tool', title: '风', body: '雨' },
      { ...fields, class: 'episode', trustSource: 'tool', title: '山', body: '川' },
    ],
    { source: 'r299-import' },
  );
  const after = store.muNow();
  const delta = after - before;
  assert.ok(Math.abs(delta - Math.log(3)) < 1e-9, `batch delta ${delta} should be log(3) (1 + 1 + 1)`);
  assert.ok(delta < 2 * Math.LN2, 'one batch advance, not one log(2) per entry');
  const trail = store.muTrail(10);
  assert.equal(trail.length, trailBefore + 1);
  assert.equal(trail[trail.length - 1].reason, 'import');
  assert.equal(trail[trail.length - 1].add, 2);
  for (const id of ids) {
    const row = store.db.prepare('SELECT mu_born, mu_processed FROM memory WHERE id = ?').get(id);
    assert.equal(row.mu_born, after);
    assert.equal(row.mu_processed, after);
    const usage = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(id);
    assert.ok(usage);
    assert.equal(usage.mu_touched, after);
    assert.equal(usage.p_base, 400);
    assert.equal(usage.mu_base, after);
  }
  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] });
  assert.equal(pos.untracked, 0);
  for (const id of ids) {
    const item = pos.entries.find((e) => e.id === id);
    assert.equal(item.tracked, true);
    assert.equal(item.region, 'entrance');
    assert.equal(item.p, 400);
    assert.equal(item.age, 0);
  }
  const shape = store.spaceShape();
  assert.equal(shape.total, 3);
  assert.equal(shape.untracked, 0);
  assert.equal(shape.regions.entrance, 3);
  assert.equal(shape.regions.unknown, 0);
  const drift = doctorRow(store, paths, 'drift');
  assert.ok(drift.detail.startsWith('3 fresh / 0 aging / 0 stale'), drift.detail);
  assert.equal(drift.detail.includes('unanchored'), false);
});

test('r299: a duplicate-only writeMany batch advances nothing but still anchors its rows', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  store.write({ ...fields, class: 'episode', trustSource: 'user', title: '天', body: '地' });
  const before = store.muNow();
  const trailBefore = store.muTrail(10).length;
  const ids = store.writeMany([{ ...fields, class: 'episode', trustSource: 'tool', title: '天', body: '地' }], { source: 'r299-dup' });
  assert.equal(store.muNow(), before, 'an exact duplicate adds no novelty and records no mu event');
  assert.equal(store.muTrail(10).length, trailBefore);
  const id = ids[0];
  const row = store.db.prepare('SELECT mu_born, mu_processed FROM memory WHERE id = ?').get(id);
  assert.equal(row.mu_born, before);
  assert.equal(row.mu_processed, before);
  const usage = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(id);
  assert.ok(usage);
  assert.equal(usage.mu_touched, before);
  assert.equal(usage.p_base, 400);
  const item = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((e) => e.id === id);
  assert.equal(item.tracked, true);
  assert.equal(item.region, 'entrance');
  assert.equal(store.spaceShape().untracked, 0);
});

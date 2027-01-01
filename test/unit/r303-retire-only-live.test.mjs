import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 303 (8.6.248) — maintenance retirement only considers currently live, open-ended entries.
 *
 * On 8.6.247 the muRetireAfter sweep was `UPDATE memory SET valid_to = ?, updated_at = ? WHERE status = 'active'
 * AND valid_to IS NULL AND <latest activity reading> <= cutoff`. Since 8.6.243 the present-time read surfaces require
 * `valid_from <= now` and `archived_at IS NULL`, so the sweep retired two things it should not: an entry whose
 * valid_from lies in the future (never live yet) got valid_to = now < valid_from — an invalid interval that can never
 * be live; and an archived entry (a person's set-aside) had its event-time interval rewritten. Observed before the
 * fix (temporary Store probe, muRetireAfter=15, muNow 20.183400862268186, cutoff 5.183400862268186): after writing a
 * future-valid open entry (valid_from = now + 3600000, valid_to null), archiving a second entry and writing a third
 * never-used entry plus fillers, maintenance returned {expiredWorking:0, closedCandidates:11, reindexed:false,
 * optimized:true}; the future entry ended with validFrom 1800003600000 / validTo 1800000000000 (invalidInterval
 * true), the archived entry with validFrom 1800000000000 / validTo 1800000000000 and archivedAt 1800000000000, and
 * list({live:true}) no longer included the future entry (it never became live).
 *
 * Fix (comment notes 8.6.248 / round 303; only src/host/store/store.js changed; default muRetireAfter stays 0): the
 * sweep adds `archived_at IS NULL AND valid_from <= ?` (bound to the sweep's now) so it matches the live predicate
 * used by stats/list/search. Archived heads and entries not yet valid are left untouched.
 */
function write(store, fields, title, body, extra = {}) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body, ...extra }).entry;
}

function fillTo(store, fields, target) {
  for (let i = 0; i < 400 && store.muNow() < target; i += 1) {
    write(store, fields, `r303 filler ${i} vv${i}`, `r303 filler body ${i} distinct ${i} qq${i * 37 % 101}`);
  }
  assert.ok(store.muNow() >= target, `fillers should advance μ past ${target}, got ${store.muNow()}`);
}

test('r303: a future-valid open entry is not retired before it becomes valid, and is retired once live and stale', (t) => {
  const base = 1_800_000_000_000;
  let now = base;
  const { store, scopes } = openTestStore(t, { muRetireAfter: 15 }, { now: () => now });
  const fields = workspaceFields(scopes);
  const future = write(store, fields, 'r303 future valid', 'r303 future unique body', { validFrom: base + 3_600_000, validTo: null });
  const stale = write(store, fields, 'r303 stale open', 'r303 stale unique body');
  fillTo(store, fields, 20);
  const summary = store.maintenance();
  assert.ok(summary.closedCandidates > 0, 'the sweep still retires currently live stale entries');
  assert.equal(store.get(future.id).entry.validTo, null, 'the future-valid entry keeps its open interval');
  assert.equal(store.get(future.id).entry.validFrom, base + 3_600_000);
  assert.notEqual(store.get(stale.id).entry.validTo, null, 'the currently live stale entry is retired');

  now = base + 3_600_001;
  const second = store.maintenance();
  assert.equal(store.get(future.id).entry.validTo, now, 'once valid_from has passed and it is stale, it can be retired');
  assert.ok(second.closedCandidates >= 1);
  assert.ok(store.get(future.id).entry.validTo >= store.get(future.id).entry.validFrom, 'retirement never creates an invalid interval');
});

test('r303: an archived entry keeps its event-time interval (maintenance skips archived heads)', (t) => {
  const { store, scopes } = openTestStore(t, { muRetireAfter: 15 });
  const fields = workspaceFields(scopes);
  const archived = write(store, fields, 'r303 archived entry', 'r303 archived unique body');
  store.archive(archived.id, true, { actor: 'panel', reason: 'r303 archive' });
  const live = write(store, fields, 'r303 live stale entry', 'r303 live unique body');
  fillTo(store, fields, 20);
  const summary = store.maintenance();
  assert.ok(summary.closedCandidates > 0, 'the sweep still retires currently live stale entries');
  assert.equal(store.get(archived.id).entry.validTo, null, 'the archived entry keeps validTo null');
  assert.ok(store.get(archived.id).entry.archivedAt !== null, 'it stays archived');
  assert.notEqual(store.get(live.id).entry.validTo, null, 'the live stale entry is retired');
});

test('r303: already-closed and soft-deleted heads are not rewritten by the sweep', (t) => {
  const base = 1_800_000_000_000;
  let now = base;
  const { store, scopes } = openTestStore(t, { muRetireAfter: 15 }, { now: () => now });
  const fields = workspaceFields(scopes);
  const expired = write(store, fields, 'r303 expired entry', 'r303 expired unique body', { validFrom: base - 7_200_000, validTo: base - 3_600_000 });
  const deleted = write(store, fields, 'r303 deleted entry', 'r303 deleted unique body');
  store.forget(deleted.id, { mode: 'soft', reason: 'r303 delete', actor: 'panel' });
  const stale = write(store, fields, 'r303 stale live', 'r303 stale live unique body');
  fillTo(store, fields, 20);
  const summary = store.maintenance();
  assert.ok(summary.closedCandidates > 0, 'the sweep still retires currently live stale entries');
  assert.equal(store.get(expired.id).entry.validTo, base - 3_600_000, 'an already-closed entry keeps its validTo');
  assert.equal(store.get(deleted.id).entry.validTo, null, 'a soft-deleted entry is not touched by retirement');
  assert.equal(store.get(deleted.id).entry.status, 'deleted');
  assert.notEqual(store.get(stale.id).entry.validTo, null);
});

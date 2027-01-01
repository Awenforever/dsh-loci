import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 301 (8.6.246) — maintenance retirement follows the latest activity reading, not the pre-axis `mu_touched`.
 *
 * ARCHITECTURE §5.2 moved position onto the anchor pair (p_base, mu_base) in 6.0.0 and recordInjection stopped
 * updating `mu_touched` (the axis commit deliberately removed `mu_touched = excluded.mu_touched` from its ON
 * CONFLICT); recordRead kept updating it, and a wording edit only refreshes `mu_processed`. `maintenance()`'s
 * `muRetireAfter` sweep still compared only `mu_touched`, so with a positive threshold an entry injected moments ago
 * was closed while a read entry survived. Observed before the fix (temporary Store probe, muRetireAfter=15):
 * muNow 20.196 → after injection 20.198 → after read 20.200 (cutoff 5.200); the injected entry held
 * mu_touched 1.191 / mu_active 20.198 / inject_count 1 and was closed by maintenance(validTo set), the read entry
 * held mu_touched 20.200 / mu_active 20.200 and stayed open, and the never-used entry (mu_touched 0.693) closed.
 *
 * Fix (comment notes 8.6.246 / round 301; only src/host/store/store.js changed; default muRetireAfter stays 0):
 * the stale predicate compares the maximum of `memory.mu_processed` (write / update / merge), `memory_usage.mu_active`
 * (inject / read) and `memory_usage.mu_touched`; a missing usage row still falls back to 0.
 */
function write(store, fields, title, body, extra = {}) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body, ...extra }).entry;
}

function fillTo(store, fields, target) {
  for (let i = 0; i < 400 && store.muNow() < target; i += 1) {
    write(store, fields, `r301 filler ${i} vv${i}`, `r301 filler body ${i} distinct ${i} qq${i * 37 % 101}`);
  }
  assert.ok(store.muNow() >= target, `fillers should advance μ past ${target}, got ${store.muNow()}`);
}

function usage(store, id) {
  return store.db.prepare('SELECT mu_touched, mu_active, inject_count, read_count FROM memory_usage WHERE id = ?').get(id);
}

test('r301: a recent injection keeps an entry alive in the retirement sweep (use stamp mu_active)', (t) => {
  const { store, scopes } = openTestStore(t, { muRetireAfter: 15 });
  const fields = workspaceFields(scopes);
  const never = write(store, fields, 'r301 never used', 'r301 never used unique body');
  const injected = write(store, fields, 'r301 injected recently', 'r301 injected unique body');
  const read = write(store, fields, 'r301 read recently', 'r301 read unique body');
  fillTo(store, fields, 20);
  store.recordInjection({ bytes: 10, listed: 1, hidden: 0, ids: [injected.id] });
  store.recordRead(read.id);
  const cutoff = store.muNow() - 15;
  const injectedUsage = usage(store, injected.id);
  assert.equal(injectedUsage.inject_count, 1);
  assert.ok(injectedUsage.mu_touched <= cutoff, 'the legacy touch stamp is older than the cutoff');
  assert.ok(injectedUsage.mu_active > cutoff, 'the use stamp is fresher than the cutoff');
  const readUsage = usage(store, read.id);
  assert.equal(readUsage.read_count, 1);
  assert.ok(readUsage.mu_active > cutoff);

  const summary = store.maintenance();
  assert.equal(summary.expiredWorking, 0);
  assert.notEqual(store.get(never.id).entry.validTo, null, 'a never-used entry older than the cutoff is retired');
  assert.equal(store.get(injected.id).entry.validTo, null, 'the recently injected entry survives');
  assert.equal(store.get(read.id).entry.validTo, null, 'the recently read entry survives');
});

test('r301: a substantive or wording edit also keeps an entry alive (processed reading)', (t) => {
  const { store, scopes } = openTestStore(t, { muRetireAfter: 15 });
  const fields = workspaceFields(scopes);
  const never = write(store, fields, 'r301 edit never', 'r301 edit never body');
  const claimed = write(store, fields, 'r301 edit claim base', 'r301 edit claim base body');
  const worded = write(store, fields, 'r301 edit wording base', 'r301 edit wording base body');
  fillTo(store, fields, 20);
  store.update(claimed.id, { body: 'r301 edit claim v2 body alpha', change: 'claim', evidence: { quote: 'r301 claim evidence' } });
  store.update(worded.id, { body: 'r301 edit wording v2 body beta', change: 'wording' });
  const now = store.muNow();
  const cutoff = now - 15;
  assert.ok(store.get(claimed.id).entry.muProcessed > cutoff);
  assert.ok(store.get(worded.id).entry.muProcessed > cutoff);
  const wordedUsage = usage(store, worded.id);
  assert.ok(wordedUsage.mu_touched <= cutoff, 'a wording edit leaves the legacy touch stamp at birth');
  assert.equal(wordedUsage.mu_active, null, 'a wording edit is not a use');

  const summary = store.maintenance();
  assert.equal(summary.expiredWorking, 0);
  assert.notEqual(store.get(never.id).entry.validTo, null);
  assert.equal(store.get(claimed.id).entry.validTo, null, 'the recently edited claim survives');
  assert.equal(store.get(worded.id).entry.validTo, null, 'the recently worded entry survives');
});

test('r301: a freshly processed entry with no usage row survives, and the fallback still retires old entries', (t) => {
  const { store, scopes } = openTestStore(t, { muRetireAfter: 15 });
  const fields = workspaceFields(scopes);
  const stale = write(store, fields, 'r301 stale row', 'r301 stale unique body');
  fillTo(store, fields, 20);
  const fresh = write(store, fields, 'r301 fresh no usage', 'r301 fresh unique body');
  store.db.prepare('DELETE FROM memory_usage WHERE id = ?').run(fresh.id);
  assert.equal(usage(store, fresh.id), undefined);

  const summary = store.maintenance();
  assert.equal(summary.expiredWorking, 0);
  assert.notEqual(store.get(stale.id).entry.validTo, null, 'an old entry without fresher stamps is retired');
  assert.equal(store.get(fresh.id).entry.validTo, null, 'a fresh mu_processed reading protects an entry without a usage row');
});

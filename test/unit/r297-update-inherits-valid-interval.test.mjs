import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 297 (8.6.242) — an edit keeps the entry's event-time interval unless the caller restates or clears it.
 *
 * Observed on the 8.6.241 source: `update()` wrote `validFrom: Number.isFinite(input.validFrom) ? input.validFrom : now`
 * and `validTo: Number.isFinite(input.validTo) ? input.validTo : null` into the new revision. Editing a future-valid
 * entry lost its end (`validTo` became null, validFrom became now) and editing an expired entry made it live again
 * (`[now, null)`), while wording/tags/archived_at/provenance were inherited. `merge` calls `update` for its target, so
 * a merged target lost its interval too. The fix inherits both endpoints from the head when the field is undefined,
 * lets a finite number override them, and keeps `validTo: null` as an explicit clear to open-ended.
 */
test('r297: update inherits validFrom/validTo for future-valid, expired and live entries', (t) => {
  const { store, scopes } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active', evidence: { quote: 'r297 probe' } };
  const now = Date.now();
  const past = now - 5_000_000;
  const future = store.write({ ...base, title: 'r297 future entry', body: 'r297 future body', validFrom: past, validTo: now + 3_600_000 }).entry;
  const expired = store.write({ ...base, title: 'r297 expired entry', body: 'r297 expired body', validFrom: past, validTo: now - 3_600_000 }).entry;
  const live = store.write({ ...base, title: 'r297 live entry', body: 'r297 live body', validFrom: past }).entry;

  const editedFuture = store.update(future.id, { body: 'r297 future body edited' }).entry;
  assert.equal(editedFuture.validFrom, future.validFrom, 'the future-valid entry keeps its start');
  assert.equal(editedFuture.validTo, future.validTo, 'the future-valid entry keeps its end');
  assert.equal(editedFuture.revision, 2);

  const editedExpired = store.update(expired.id, { body: 'r297 expired body edited' }).entry;
  assert.equal(editedExpired.validFrom, expired.validFrom, 'the expired entry keeps its start');
  assert.equal(editedExpired.validTo, expired.validTo, 'the expired entry keeps its end');
  const liveIds = store.list({ scopeKeys: [base.scopeKey], live: true }).items.map((item) => item.id);
  assert.equal(liveIds.includes(editedExpired.id), false, 'editing an expired entry does not resurrect it as live');
  assert.equal(liveIds.includes(editedFuture.id), true, 'a future-valid entry stays live');
  assert.equal(liveIds.includes(live.id), true);
  assert.equal(store.stats({ scopeKeys: [base.scopeKey] }).live, 2);

  const editedLive = store.update(live.id, { title: 'r297 live entry renamed' }).entry;
  assert.equal(editedLive.validFrom, live.validFrom, 'an open entry keeps its historical validFrom');
  assert.equal(editedLive.validTo, null);
});

test('r297: update accepts an explicit override or an explicit clear to open-ended', (t) => {
  const { store, scopes } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active', evidence: { quote: 'r297 probe' } };
  const now = Date.now();
  const entry = store.write({ ...base, title: 'r297 override entry', body: 'r297 override body', validFrom: now - 5_000_000, validTo: now + 3_600_000 }).entry;

  const cleared = store.update(entry.id, { validTo: null, body: 'r297 cleared body' }).entry;
  assert.equal(cleared.validTo, null, 'an explicit validTo: null clears the end');
  assert.equal(cleared.validFrom, entry.validFrom, 'the start is still inherited when only validTo is cleared');

  const overridden = store.update(entry.id, { validFrom: now - 1_000, validTo: now + 7_200_000, body: 'r297 overridden body' }).entry;
  assert.equal(overridden.validFrom, now - 1_000, 'an explicit finite validFrom overrides the inherited start');
  assert.equal(overridden.validTo, now + 7_200_000, 'an explicit finite validTo overrides the inherited end');
});

test('r297: a merge keeps the target event-time interval (merge edits the target through update)', (t) => {
  const { store, scopes } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active', evidence: { quote: 'r297 probe' } };
  const now = Date.now();
  const target = store.write({ ...base, title: 'r297 merge target', body: 'r297 target body', validFrom: now - 5_000_000, validTo: now + 3_600_000 }).entry;
  const source = store.write({ ...base, title: 'r297 merge source', body: 'r297 source body' }).entry;
  const merged = store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r297 merge', body: 'r297 merged target body' }).entry;
  assert.equal(merged.validFrom, target.validFrom, 'the merge target keeps its event-time start');
  assert.equal(merged.validTo, target.validTo, 'the merge target keeps its event-time end');
  assert.equal(store.list({ scopeKeys: [base.scopeKey], live: true }).items.some((item) => item.id === target.id), true);
  assert.equal(store.get(source.id).entry.status, 'superseded');
});

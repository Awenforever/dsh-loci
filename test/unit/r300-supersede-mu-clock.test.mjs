import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 300 (8.6.245) — the documented `+ ln2 · superseded` term of the μ equation is finally driven by Store.
 *
 * ARCHITECTURE §5.1 states Δμ = log(accretion+1) + ln2·superseded + 0.01·ln2·turn + log(activity+1), and
 * `muDelta` implements the `superseded` option (tested since r183), but on the 8.6.244 source `Store` never passed
 * `superseded` to `#advanceMu`: a substantive update (change claim/reversal) superseded the old claim without moving
 * μ, and a merge superseded its sources without moving μ. A claim change also reset mu_born/mu_processed to the
 * pre-update clock while leaving the memory_usage anchor at the old claim's spot: on the probe target had advanced
 * to p=393.56 while its age became 0. Observed before the fix (temporary Store probe): substantive update muBefore
 * 7.133494325820056 → muAfter identical (delta 0, trail unchanged at 21), revised mu_born=mu_processed=7.133494…,
 * usage mu_base=0.693147…, p_base=400, mu_touched=0.693147…, muPositions p=393.56 / age=0; wording update delta 0;
 * merge of two sources muBefore 8.741089992132702 → muAfter identical (delta 0, trail unchanged), sources both
 * superseded, merged muBorn 7.771071655225191 / muProcessed 8.741089992132702, target usage mu_base
 * 7.771071655225191.
 *
 * Fix (comments note 8.6.245 / round 300; only src/host/store/store.js changed; no schema/threshold/weight/tool-rule/
 * tool-schema/storage-format/live-config change): update() computes `claimMu`: for a substantive change it calls
 * `#advanceMu({ superseded: 1, reason: 'supersede', now })` (exactly ln2), otherwise `this.muNow()`; the new revision
 * gets muBorn = claimMu (unless an explicit finite muBorn is supplied, as merge's oldest-parent rule does) and
 * muProcessed = claimMu; a substantive change also calls `#anchorEntrance(id, claimMu)` (upsert memory_usage
 * mu_touched = mu, p_base = entranceDepth, mu_base = mu, preserving inject/read/hit/last-used counters — factored out
 * of #stampBirthMu). merge() advances μ once after superseding its sources with
 * `{ superseded: sources.length, reason: 'merge', now }` (ln2 per source), sets the target's new revision
 * mu_processed to the final clock (drift zero), and returns the refreshed entry. Wording edits keep the prior
 * behaviour: no clock movement, inherited muBorn and inherited anchor.
 */
function write(store, fields, title, body, extra = {}) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body, ...extra }).entry;
}

test('r300: a substantive update advances μ by ln2, starts the new claim at that reading, and resets the entrance anchor while keeping usage counters', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r300 target claim', 'the window is thirty minutes');
  for (let i = 0; i < 6; i += 1) {
    write(store, fields, `r300 filler ${i}`, `filler body ${i} zx${i} qq${i}`);
  }
  store.db.prepare('UPDATE memory_usage SET inject_count = 7, read_count = 3, hit = 2 WHERE id = ?').run(target.id);
  const beforePos = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((e) => e.id === target.id);
  assert.ok(beforePos.p < 400, `the old claim should have drifted left from the entrance, got p=${beforePos.p}`);

  const before = store.muNow();
  const trailBefore = store.muTrail(100).length;
  const revised = store.update(target.id, {
    title: 'r300 target claim v2',
    body: 'the window is forty five minutes',
    change: 'claim',
    evidence: { quote: 'updated evidence' },
  }).entry;
  const after = store.muNow();
  assert.ok(Math.abs(after - before - Math.LN2) < 1e-12, `a substantive update advances μ by ln2, got ${after - before}`);
  assert.equal(revised.muBorn, after);
  assert.equal(revised.muProcessed, after);
  const row = store.db.prepare('SELECT mu_born, mu_processed FROM memory WHERE id = ? AND revision = ?').get(target.id, revised.revision);
  assert.equal(row.mu_born, after);
  assert.equal(row.mu_processed, after);
  const rev1 = store.get(target.id).history.find((h) => h.revision === 1);
  assert.ok(rev1, 'revision 1 stays in the history');
  assert.equal(rev1.status, 'superseded');
  const usage = store.db.prepare('SELECT mu_touched, p_base, mu_base, inject_count, read_count, hit FROM memory_usage WHERE id = ?').get(target.id);
  assert.equal(usage.mu_touched, after);
  assert.equal(usage.p_base, 400);
  assert.equal(usage.mu_base, after);
  assert.equal(usage.inject_count, 7, 'usage counters survive the new-birth anchor');
  assert.equal(usage.read_count, 3);
  assert.equal(usage.hit, 2);
  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((e) => e.id === target.id);
  assert.equal(pos.p, 400, 'the new claim is born at the entrance');
  assert.equal(pos.age, 0);
  assert.equal(pos.region, 'entrance');
  const trail = store.muTrail(100);
  assert.equal(trail.length, trailBefore + 1);
  assert.equal(trail[trail.length - 1].reason, 'supersede');
  assert.equal(trail[trail.length - 1].add, 0);
  assert.equal(trail[trail.length - 1].use, 0);
  assert.ok(Math.abs(trail[trail.length - 1].delta - Math.LN2) < 1e-12);
});

test('r300: a merge advances μ by ln2 per superseded source and leaves the target processed at the final clock', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r300 merge target', 'r300 merge target body');
  const s1 = write(store, fields, 'r300 merge source one', 'r300 merge source one body');
  const s2 = write(store, fields, 'r300 merge source two', 'r300 merge source two body');
  store.db.prepare('UPDATE memory_usage SET inject_count = 5, read_count = 2, hit = 1 WHERE id = ?').run(target.id);
  store.db.prepare('UPDATE memory_usage SET inject_count = 9 WHERE id = ?').run(s1.id);
  const before = store.muNow();
  const trailBefore = store.muTrail(100).length;
  const merged = store.merge({ targetId: target.id, sourceIds: [s1.id, s2.id], reason: 'r300 merge', body: 'r300 merged target body' }).entry;
  const after = store.muNow();
  assert.ok(Math.abs(after - before - 2 * Math.LN2) < 1e-12, `two superseded sources advance μ by 2*ln2, got ${after - before}`);
  assert.equal(merged.muBorn, target.muBorn, 'the merged entry is still as old as its oldest parent');
  assert.equal(merged.muProcessed, after, 'the merged entry was just processed at the final clock');
  assert.equal(store.get(target.id).entry.muProcessed, after);
  assert.equal(store.get(s1.id).entry.status, 'superseded');
  assert.equal(store.get(s2.id).entry.status, 'superseded');
  const usage = store.db.prepare('SELECT inject_count, mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(target.id);
  assert.equal(usage.inject_count, 9, 'merge still aggregates exposure as the maximum');
  assert.equal(usage.p_base, 400);
  assert.equal(usage.mu_base, target.muBorn);
  const trail = store.muTrail(100);
  assert.equal(trail.length, trailBefore + 1);
  assert.equal(trail[trail.length - 1].reason, 'merge');
  assert.equal(trail[trail.length - 1].add, 0);
  assert.ok(Math.abs(trail[trail.length - 1].delta - 2 * Math.LN2) < 1e-12);
});

test('r300: wording updates leave μ and the anchor untouched, while reversal updates advance ln2 like claim', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const entry = write(store, fields, 'r300 wording base', 'r300 original body');
  write(store, fields, 'r300 other note', 'r300 other body text');
  const beforeWording = store.muNow();
  const trailBefore = store.muTrail(100).length;
  const worded = store.update(entry.id, { body: 'r300 rephrased body', change: 'wording' }).entry;
  assert.equal(store.muNow(), beforeWording, 'a wording edit does not move the clock');
  assert.equal(store.muTrail(100).length, trailBefore);
  assert.equal(worded.muBorn, entry.muBorn, 'a wording edit keeps the birth reading');
  assert.equal(worded.muProcessed, beforeWording);
  const wordedUsage = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(entry.id);
  assert.equal(wordedUsage.mu_touched, entry.muBorn);
  assert.equal(wordedUsage.p_base, 400);
  assert.equal(wordedUsage.mu_base, entry.muBorn);

  const reversed = store.update(entry.id, { body: 'r300 reversed body', change: 'reversal' }).entry;
  const after = store.muNow();
  assert.ok(Math.abs(after - beforeWording - Math.LN2) < 1e-12, 'a reversal advances μ by ln2');
  assert.equal(reversed.muBorn, after);
  assert.equal(reversed.muProcessed, after);
  const usage = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(entry.id);
  assert.equal(usage.mu_touched, after);
  assert.equal(usage.p_base, 400);
  assert.equal(usage.mu_base, after);
  const trail = store.muTrail(100);
  assert.equal(trail.length, trailBefore + 1);
  assert.equal(trail[trail.length - 1].reason, 'supersede');
  assert.ok(Math.abs(trail[trail.length - 1].delta - Math.LN2) < 1e-12);
});

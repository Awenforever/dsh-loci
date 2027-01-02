import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { normalizeTitle } from '../../src/host/inject/sanitize.js';
import { createTools } from '../../src/host/tools/tools.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 310 (8.6.255) — a merge's declared `change` is a lineage label, not a second clock event.
 *
 * Observed on the 8.6.254 source (temporary Store probe): `Store.merge()` passes `change` into `update()`, so a merge
 * that declares `change: 'claim' | 'reversal'` ran update()'s fresh-claim branch *and* the merge's own supersede
 * advance. With two sources μ moved 3·ln2 (trail `supersede` + `merge`) instead of once by 2·ln2; the entrance anchor
 * was reset to the intermediate claim reading (`mu_touched = mu_base = claimMu`, p_base 400) while `muBorn` stayed the
 * oldest parent's, so age (after − oldest parent) disagreed with position (400 − 2·ln2) and `sinceRecall` reported
 * 2·ln2 although no recall happened. The tool reply for action=merge, change=claim also said "the old wording was not
 * inherited" right before listing the parents' titles under "still findable as:".
 *
 * Fix (comments note 8.6.255 / round 310; src/host/store/store.js and src/host/tools/tools.js): update() treats a
 * revision with an explicit `muBorn` (merge's oldest-parent rule) as not a fresh claim — `newClaim = substantive &&
 * input.muBorn === undefined` drives the ln2 advance, the muBorn fallback and #anchorEntrance — so merge's single
 * `merge` event (ln2 per source) is the only clock advance, the merged entry keeps its oldest-parent muBorn, inherited
 * anchor and usage counters, and `change` still lands on lineage. renderRevise only prints the "old wording was not
 * inherited" notice for rewrites, not for merges (which keep every parent's alias and evidence by composite
 * inheritance). No schema/threshold/weight/tool-schema/storage-format/live-config change.
 */
function write(store, fields, title, body) {
  return store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title, body, evidence: { quote: `${title} quote` } }).entry;
}

test('r310: merge({change:"claim"}) advances μ once by ln2 per superseded source, keeps the oldest-parent muBorn and the inherited anchor, and records the change on lineage', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r310 claim target', 'the rollback window is thirty minutes');
  const s1 = write(store, fields, 'r310 claim source one', 'source one body');
  const s2 = write(store, fields, 'r310 claim source two', 'source two body');
  store.db.prepare('UPDATE memory_usage SET inject_count = 5, read_count = 2, hit = 1 WHERE id = ?').run(target.id);
  const before = store.muNow();
  const trailBefore = store.muTrail(100).length;
  const usageBefore = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(target.id);

  const merged = store.merge({ targetId: target.id, sourceIds: [s1.id, s2.id], reason: 'r310 claim merge', body: 'the rollback window is forty five minutes', change: 'claim' }).entry;
  const after = store.muNow();
  assert.ok(Math.abs(after - before - 2 * Math.LN2) < 1e-12, `two superseded sources advance μ once by 2*ln2, got ${(after - before) / Math.LN2}*ln2`);
  const trail = store.muTrail(100);
  assert.equal(trail.length, trailBefore + 1, 'one μ event, not a supersede event plus a merge event');
  assert.equal(trail[trail.length - 1].reason, 'merge');
  assert.equal(trail[trail.length - 1].add, 0);
  assert.equal(trail[trail.length - 1].use, 0);
  assert.ok(Math.abs(trail[trail.length - 1].delta - 2 * Math.LN2) < 1e-12);

  assert.equal(merged.muBorn, target.muBorn, 'the merged entry is still as old as its oldest parent');
  assert.equal(merged.muProcessed, after, 'the merged entry was just processed at the final clock');
  assert.equal(merged.lineage.change, 'claim', 'the declared change is still recorded on lineage');
  assert.ok(merged.aliases.includes(normalizeTitle(target.title)), 'a merge keeps every parent title findable');
  assert.equal(Array.isArray(merged.evidence.derivedFrom) ? merged.evidence.derivedFrom.length : 0, 3, 'every parent evidence travels under derivedFrom');
  assert.equal(store.get(s1.id).entry.status, 'superseded');
  assert.equal(store.get(s2.id).entry.status, 'superseded');

  const usage = store.db.prepare('SELECT inject_count, read_count, hit, mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(target.id);
  assert.equal(usage.inject_count, 5, 'usage counters survive');
  assert.equal(usage.read_count, 2);
  assert.equal(usage.hit, 1);
  assert.equal(usage.mu_touched, usageBefore.mu_touched, 'the anchor is inherited, not reset to an intermediate reading');
  assert.equal(usage.p_base, 400);
  assert.equal(usage.mu_base, usageBefore.mu_base);
  assert.equal(usage.mu_base, target.muBorn);

  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((e) => e.id === target.id);
  assert.ok(Math.abs(pos.p - (400 - (after - target.muBorn))) < 1e-9, `position keeps drifting from the inherited anchor, got p=${pos.p}`);
  assert.ok(Math.abs(pos.age - (after - target.muBorn)) < 1e-9);
  assert.ok(Math.abs(pos.sinceRecall - (after - target.muBorn)) < 1e-9, 'no recall-like reset happened');
});

test('r310: merge({change:"reversal"}) with an older source keeps the oldest-parent muBorn and the target inherited anchor, with a single ln2-per-source advance', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const oldest = write(store, fields, 'r310 reversal oldest source', 'the oldest parent body');
  const target = write(store, fields, 'r310 reversal target', 'the reversal target body');
  const s2 = write(store, fields, 'r310 reversal source two', 'reversal source two body');
  assert.ok(oldest.muBorn < target.muBorn, 'the source is older than the target');
  const before = store.muNow();
  const trailBefore = store.muTrail(100).length;
  const usageBefore = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(target.id);

  const merged = store.merge({ targetId: target.id, sourceIds: [oldest.id, s2.id], reason: 'r310 reversal merge', body: 'the reversed claim', change: 'reversal' }).entry;
  const after = store.muNow();
  assert.ok(Math.abs(after - before - 2 * Math.LN2) < 1e-12);
  const trail = store.muTrail(100);
  assert.equal(trail.length, trailBefore + 1);
  assert.equal(trail[trail.length - 1].reason, 'merge');
  assert.equal(merged.muBorn, oldest.muBorn, 'the oldest source, not the target, sets the merged age');
  assert.equal(merged.muProcessed, after);
  assert.equal(merged.lineage.change, 'reversal');
  assert.ok(
    merged.aliases.includes(normalizeTitle(target.title)) &&
      merged.aliases.includes(normalizeTitle(oldest.title)) &&
      merged.aliases.includes(normalizeTitle(s2.title)),
  );
  assert.equal(store.get(oldest.id).entry.status, 'superseded');
  assert.equal(store.get(s2.id).entry.status, 'superseded');

  const usage = store.db.prepare('SELECT mu_touched, p_base, mu_base FROM memory_usage WHERE id = ?').get(target.id);
  assert.equal(usage.mu_touched, usageBefore.mu_touched);
  assert.equal(usage.p_base, 400);
  assert.equal(usage.mu_base, usageBefore.mu_base, 'the target anchor is inherited, not reset to a claim reading');
  assert.equal(usage.mu_base, target.muBorn);

  const pos = store.muPositions({ scopeKeys: [fields.scopeKey] }).entries.find((e) => e.id === target.id);
  assert.ok(Math.abs(pos.p - (400 - (after - target.muBorn))) < 1e-9, 'position is evaluated from the inherited target anchor');
  assert.ok(Math.abs(pos.age - (after - oldest.muBorn)) < 1e-9, 'age is evaluated from the oldest parent');
  assert.ok(Math.abs(pos.sinceRecall - (after - target.muBorn)) < 1e-9, 'no recall-like reset happened');
});

test('r310: loci_revise merge with change=claim reports the folded parents (not "old wording was not inherited"), while modify with change=claim still reports it', async (t) => {
  const opened = openTestStore(t);
  const { store, scopes, home } = opened;
  const fields = workspaceFields(scopes);
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = fakeExec('session-tools-v2', home);
  const target = write(store, fields, 'r310 tool merge target', 'the tool merge target body');
  const source = write(store, fields, 'r310 tool merge source', 'the tool merge source body');
  const before = store.muNow();
  const value = await byName.get('loci_revise').execute({ id: target.id, action: 'merge', target: [source.id], reason: 'r310 tool merge', change: 'claim' }, exec);
  const rendered = byName.get('loci_revise').output.render({}, value).map((block) => block.text).join('\n');
  assert.equal(value.entry.lineage.change, 'claim');
  assert.deepEqual(value.merged, [source.id]);
  assert.ok(Math.abs(store.muNow() - before - Math.LN2) < 1e-12, 'one source advances μ once by ln2');
  assert.ok(rendered.includes(`folded in: ${source.id}`), rendered);
  assert.ok(rendered.includes('still findable as:') && rendered.includes(normalizeTitle(target.title)), rendered);
  assert.ok(!rendered.includes('old wording was not inherited'), `merge reply must not claim the old wording was dropped:\n${rendered}`);

  const other = write(store, fields, 'r310 tool modify target', 'the tool modify target body');
  const modified = await byName.get('loci_revise').execute({ id: other.id, action: 'modify', content: 'the rewritten claim body', change: 'claim', reason: 'r310 tool modify' }, exec);
  const modifiedText = byName.get('loci_revise').output.render({}, modified).map((block) => block.text).join('\n');
  assert.ok(modifiedText.includes('change kind: claim — the old wording was not inherited'), modifiedText);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 60 — `loci_get` learns the wall-clock question `loci_recall` already answers.
 *
 * `revision` names a revision by number; a reader asking "what did this entry say last week?" had to reconstruct the
 * history first. `loci_get({ id, asOf })` now returns the revision that was current at that instant under the same
 * temporal predicate as recall's asOf (recorded by then, event-time interval covering the instant, not yet superseded or
 * deleted then). No qualifying revision is an answer ("nothing was current then"), not an error and never the present
 * head; a later supersession/deletion is labelled "later"; and a historical read does not advance the read counter.
 */

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0); // 2026-11-01T12:00:00Z
const T1 = T0 + 3_600_000; // one hour later — the edit
const T2 = T0 + 7_200_000; // two hours later — soft delete
const V1_TITLE = '发布窗口固定在周四凌晨两点';
const V1_BODY = '发布窗口固定在周四凌晨两点到四点，第一版说法。';
const V2_TITLE = '发布窗口改到周三凌晨一点';
const V2_BODY = '发布窗口改到周三凌晨一点，第二版说法。';

function harness(t) {
  const clock = { now: T0 };
  const opened = openTestStore(t, {}, { now: () => clock.now });
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = { agent: { session: { id: 'session-asof-get', header: { cwd: opened.home, agentPreset: 'ptc' } } }, signal: { aborted: false } };
  const fields = workspaceFields(opened.scopes);
  const first = opened.store.write({
    ...fields,
    class: 'episode',
    trustSource: 'user',
    title: V1_TITLE,
    body: V1_BODY,
    evidence: V1_BODY,
  });
  clock.now = T1;
  opened.store.update(first.entry.id, { title: V2_TITLE, body: V2_BODY, evidence: V2_BODY });
  const get = byName.get('loci_get');
  const ask = async (args) => {
    const value = await get.execute(args, exec);
    const text = get.output.render({}, value)[0].text;
    return { value, text };
  };
  const readCount = () => opened.store.db.prepare('SELECT COALESCE(SUM(read_count), 0) AS n FROM memory_usage WHERE id = ?').get(first.entry.id).n;
  return { ...opened, clock, get, ask, readCount, byName, exec, id: first.entry.id };
}

test('loci_get asOf returns the revision that was current then, marks later supersession, and is not a read', async (t) => {
  const h = harness(t);
  const at = (ms) => new Date(ms).toISOString();

  // Before the memory existed: a plain answer, not the present head and not an error.
  const early = await h.ask({ id: h.id, asOf: at(T0 - 1000) });
  assert.equal(early.value.entry, undefined);
  assert.deepEqual(early.value.history, []);
  assert.equal(early.value.asOf, T0 - 1000);
  assert.match(early.text, /^No revision of this memory was current at 2026-11-01T11:59:59\.000Z/);
  assert.match(early.text, /loci_recall with asOf/, 'the miss points at the recall time-travel path');
  assert.equal(h.readCount(), 0, 'a historical miss does not advance the read counter');

  // Between the first write and the edit: the first wording, labelled superseded later.
  const before = await h.ask({ id: h.id, asOf: at(T0 + 60_000) });
  assert.equal(before.value.entry.revision, 1);
  assert.equal(before.value.entry.title, V1_TITLE);
  assert.equal(before.value.entry.body, V1_BODY);
  assert.equal(before.value.entry.validTo, T1, 'the revision was closed at the edit instant');
  assert.equal(before.value.asOf, T0 + 60_000);
  assert.equal(before.value.history.length, 2);
  assert.match(before.text, new RegExp(`^${h.id}@1 · episode · superseded later · workspace:`, 'm'));
  assert.ok(before.text.includes(`as of ${at(T0 + 60_000)}`), 'the header names the instant asked about');
  assert.ok(before.text.includes(V1_TITLE) && before.text.includes(V1_BODY), 'rendered text carries the first version');
  assert.ok(!before.text.includes(V2_TITLE) && !before.text.includes(V2_BODY), 'the later wording did not exist yet');
  assert.equal(h.readCount(), 0, 'reading a past revision is not evidence that the present head is in use');

  // Exactly at the edit instant the new revision is current (recorded_at <= asOf; the old revision's valid_to <= asOf).
  const boundary = await h.ask({ id: h.id, asOf: at(T1) });
  assert.equal(boundary.value.entry.revision, 2);
  assert.equal(boundary.value.entry.title, V2_TITLE);

  // A bare date means midnight UTC, the same reading loci_recall gives it.
  const bare = await h.ask({ id: h.id, asOf: '2026-11-02' });
  assert.equal(bare.value.asOf, Date.UTC(2026, 10, 2));
  assert.equal(bare.value.entry.revision, 2);

  // After the edit: the revision that is still the present head, worded active and stamped with the instant.
  const after = await h.ask({ id: h.id, asOf: at(T1 + 60_000) });
  assert.equal(after.value.entry.revision, 2);
  assert.equal(after.value.entry.title, V2_TITLE);
  assert.ok(after.text.includes(V2_TITLE) && !after.text.includes(V1_TITLE));
  assert.match(after.text, / · active · workspace:/);
  assert.doesNotMatch(after.text, /superseded later/);

  // includeHistory: false is honoured on the as-of path too.
  const noHistory = await h.ask({ id: h.id, asOf: at(T0 + 60_000), includeHistory: false });
  assert.equal(noHistory.value.entry.revision, 1);
  assert.deepEqual(noHistory.value.history, []);

  // Present-day get: head unchanged, no as-of stamp, and it does count as a read.
  const now = await h.ask({ id: h.id });
  assert.equal(now.value.entry.revision, 2);
  assert.equal(now.value.asOf, undefined);
  assert.match(now.text, / · active · workspace:/);
  assert.doesNotMatch(now.text, /as of /);
  assert.equal(h.readCount(), 1, 'a present-day get advances the read counter');

  // Naming the past by number is still a historical read: an older revision closed by an edit must not count as use of
  // the present head. Reading the current revision by its number is a present-day read and still counts.
  const oldByNumber = await h.ask({ id: h.id, revision: 1 });
  assert.equal(oldByNumber.value.entry.revision, 1);
  assert.equal(oldByNumber.value.entry.status, 'superseded');
  assert.equal(oldByNumber.value.asOf, undefined);
  assert.equal(h.readCount(), 1, 'numeric read of a superseded revision does not advance the read counter');
  const headByNumber = await h.ask({ id: h.id, revision: 2 });
  assert.equal(headByNumber.value.entry.revision, 2);
  assert.equal(h.readCount(), 2, 'numeric read of the current revision still advances the read counter');

  // revision and asOf are two ways to name a revision; both at once is ambiguous.
  await assert.rejects(() => h.ask({ id: h.id, revision: 1, asOf: at(T0 + 60_000) }), /pass either revision or asOf, not both/);
  // An unparseable instant is refused, never silently answered with the present head.
  await assert.rejects(() => h.ask({ id: h.id, asOf: 'yesterday' }), /asOf must be an ISO 8601 date or timestamp, got "yesterday"/);

  // The parser is strict ISO 8601, shared with loci_recall: impossible calendar dates do not roll over, non-ISO
  // strings are refused, and an offset-less timestamp means UTC (not the host's local time zone).
  for (const bad of ['2026-02-30', '0', '11/20/2026', '2026-13-01', '2026-11-01T25:00:00Z']) {
    await assert.rejects(() => h.ask({ id: h.id, asOf: bad }), /asOf must be an ISO 8601 date or timestamp/, `loci_get rejects ${bad}`);
  }
  await assert.rejects(
    () => h.byName.get('loci_recall').execute({ query: '发布窗口', asOf: '2026-02-30' }, h.exec),
    /asOf must be an ISO 8601 date or timestamp, got "2026-02-30"/,
    'loci_recall reads the clock with the same strict parser',
  );
  const utcInline = await h.ask({ id: h.id, asOf: '2026-11-01T12:00:00' });
  assert.equal(utcInline.value.asOf, T0, 'an offset-less timestamp is read as UTC');
  assert.equal(utcInline.value.entry?.revision, 1, 'the creation instant is covered by the first revision');
  const withOffset = await h.ask({ id: h.id, asOf: '2026-11-01T20:00:00+08:00' });
  assert.equal(withOffset.value.asOf, T0, 'an explicit offset names the same instant');
  assert.equal(withOffset.value.entry?.revision, 1);
});

test('loci_get asOf still shows an entry until its soft-delete instant, then answers that nothing was current', async (t) => {
  const h = harness(t);
  const at = (ms) => new Date(ms).toISOString();
  h.clock.now = T2;
  h.store.forget(h.id, { mode: 'soft', actor: 'panel', reason: 'asOf soft delete test' });

  // Between the edit and the delete the second revision was current; it only became deleted later.
  const beforeDelete = await h.ask({ id: h.id, asOf: at(T1 + 60_000) });
  assert.equal(beforeDelete.value.entry.revision, 2);
  assert.equal(beforeDelete.value.entry.title, V2_TITLE);
  assert.match(beforeDelete.text, / · deleted later · workspace:/, 'a later deletion is marked as later, not as the state then');
  assert.doesNotMatch(beforeDelete.text, / · active · /);

  // At and after the delete instant no revision is current any more.
  const atDelete = await h.ask({ id: h.id, asOf: at(T2) });
  assert.equal(atDelete.value.entry, undefined);
  assert.match(atDelete.text, /^No revision of this memory was current at /);

  // Store-level: same predicate; one millisecond earlier still answers with the deleted-later revision.
  const justBefore = h.store.getAsOf(h.id, T2 - 1);
  assert.equal(justBefore.entry.revision, 2);
  assert.equal(justBefore.entry.title, V2_TITLE);
  assert.equal(justBefore.asOf, T2 - 1);
  const storeAtDelete = h.store.getAsOf(h.id, T2);
  assert.equal(storeAtDelete.entry, undefined);
  assert.deepEqual(storeAtDelete.history, []);

  // Unknown ids still throw; a non-finite instant is refused.
  assert.throws(() => h.store.getAsOf('m_does_not_exist', T0), /m_does_not_exist/);
  assert.throws(() => h.store.getAsOf(h.id, Number.NaN), /asOf must be a finite timestamp/);
});

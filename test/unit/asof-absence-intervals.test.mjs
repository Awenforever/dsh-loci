import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 62 — absent intervals survive restore and unarchive (schema v23, review finding F1).
 *
 * Soft delete and archive write `deleted_at` / `archived_at` on the head row; restore and unarchive used to clear that
 * column, erasing the only record of the gap. An as-of query for an instant inside the gap then treated the entry as
 * present all along, because it had come back since. Now the end of an absence first writes the closed interval
 * `[start_at, end_at)` to `memory_absence`, and the as-of predicates of `store.getAsOf` (deleted gaps) and
 * `search()` / `loci_recall asOf` (deleted + archived gaps) exclude instants inside one of those intervals.
 */

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const H = 3_600_000;
const at = (ms) => new Date(ms).toISOString();
const KEY = 'absenceintervalprobe';

function harness(t) {
  const clock = { now: T0 };
  const opened = openTestStore(t, { allowHardDelete: true }, { now: () => clock.now });
  const defs = new Map(createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined }).map((definition) => [definition.name, definition]));
  const exec = { agent: { session: { id: 'session-absence', header: { cwd: opened.home, agentPreset: 'ptc' } } }, signal: { aborted: false } };
  const fields = workspaceFields(opened.scopes);
  const written = opened.store.write({ ...fields, class: 'episode', trustSource: 'user', title: `缺席区间探针 ${KEY}`, body: '第一版正文。', evidence: 'observe absence probe' });
  clock.now = T0 + H;
  opened.store.update(written.entry.id, { title: `缺席区间探针 第二版 ${KEY}`, body: '第二版正文。', evidence: 'observe absence probe v2' });
  const run = async (name, args) => {
    const definition = defs.get(name);
    const value = await definition.execute(args, exec);
    return { value, text: definition.output.render({}, value)[0].text };
  };
  const recall = (args) => run('loci_recall', args);
  const get = (args) => run('loci_get', args);
  const searchAsOf = (asOf, extra = {}) =>
    search(opened.store, { query: KEY, scopeKeys: [fields.scopeKey], statuses: ['active'], limit: 10, detail: 'snippet', now: clock.now, asOf, ...extra });
  const gaps = (id = written.entry.id) =>
    opened.store.db.prepare('SELECT kind, start_at AS startAt, end_at AS endAt FROM memory_absence WHERE id = ? ORDER BY kind, start_at').all(id).map((row) => ({ ...row }));
  return { ...opened, clock, defs, exec, fields, id: written.entry.id, recall, get, searchAsOf, gaps };
}

test('a restored soft deletion stays absent in every as-of view for the deleted interval (schema v23)', async (t) => {
  const h = harness(t);
  const T2 = T0 + 2 * H;
  const T3 = T0 + 3 * H;
  h.clock.now = T2;
  h.store.forget(h.id, { mode: 'soft', actor: 'panel', reason: 'probe delete' });
  // While the entry is still deleted the column predicate already hides it.
  assert.equal(h.store.getAsOf(h.id, T2 + 1).entry, undefined);
  assert.equal((await h.searchAsOf(T2 + 1)).total, 0);

  h.clock.now = T3;
  h.store.forget(h.id, { mode: 'restore', actor: 'panel' });
  assert.deepEqual(h.gaps(), [{ kind: 'deleted', startAt: T2, endAt: T3 }], 'the closed deleted interval is recorded before deleted_at is cleared');

  // After the restore plain reads answer the present again...
  const now = await h.get({ id: h.id });
  assert.equal(now.value.entry.revision, 2);
  assert.equal(now.value.entry.deletedAt, null);
  // ...but the deleted interval stays empty in every as-of door.
  const during = await h.get({ id: h.id, asOf: at(T2 + 1) });
  assert.equal(during.value.entry, undefined, 'getAsOf inside the restored gap has no current revision');
  assert.match(during.text, /^No revision of this memory was current at /);
  assert.equal((await h.searchAsOf(T2 + 1)).total, 0, 'search asOf hides the restored entry inside its deleted gap');
  const recalledDuring = await h.recall({ query: KEY, asOf: at(T2 + 1) });
  assert.equal(recalledDuring.value.total, 0, 'loci_recall asOf hides it too');

  // Outside the gap the history is intact: before the delete the second revision, before the edit the first.
  const beforeDelete = await h.get({ id: h.id, asOf: at(T1 + 1000) });
  assert.equal(beforeDelete.value.entry.revision, 2);
  assert.ok(beforeDelete.text.includes('第二版正文'));
  assert.equal((await h.recall({ query: KEY, asOf: at(T1 + 1000) })).value.total, 1);
  const beforeEdit = await h.get({ id: h.id, asOf: at(T0 + 1) });
  assert.equal(beforeEdit.value.entry.revision, 1);
  assert.ok(beforeEdit.text.includes('第一版正文'));

  // The gap is [start, end): at the delete instant the entry is already absent; at the restore instant it is current again.
  assert.equal((await h.get({ id: h.id, asOf: at(T2) })).value.entry, undefined);
  assert.equal((await h.searchAsOf(T2)).total, 0);
  assert.equal((await h.get({ id: h.id, asOf: at(T3) })).value.entry?.revision, 2);
  assert.equal((await h.searchAsOf(T3)).total, 1);
});
const T1 = T0 + H;

test('an archived-then-unarchived entry stays hidden from recall as-of inside the archived gap; by-id getAsOf still reads archived history', async (t) => {
  const h = harness(t);
  const T2 = T0 + 2 * H;
  const T3 = T0 + 3 * H;
  const T4 = T0 + 4 * H;
  const T5 = T0 + 5 * H;
  h.clock.now = T2;
  h.store.archive(h.id, true, { actor: 'panel', reason: 'probe archive' });
  h.clock.now = T2 + 1000;
  h.store.archive(h.id, true, { actor: 'panel', reason: 'repeat archive keeps the first start' });
  assert.equal((await h.recall({ query: KEY, asOf: at(T2 + 500) })).value.total, 0, 'while archived, recall asOf inside the gap returns nothing');

  h.clock.now = T3;
  const afterFirst = h.store.archive(h.id, false, { actor: 'panel', reason: 'probe unarchive' });
  assert.equal(afterFirst.archivedAt, null);
  assert.deepEqual(h.gaps(), [{ kind: 'archived', startAt: T2, endAt: T3 }], 'repeated archive kept the first start; unarchive closed the gap');
  assert.equal((await h.recall({ query: KEY, asOf: at(T2 + 500) })).value.total, 0, 'inside the archived gap recall asOf returns nothing even after unarchive');
  assert.equal((await h.searchAsOf(T2 + 500)).total, 0);
  assert.equal((await h.recall({ query: KEY, asOf: at(T1 + 1000) })).value.total, 1, 'before the archive the entry was in use');
  assert.equal((await h.recall({ query: KEY, asOf: at(T3) })).value.total, 1, 'at the unarchive instant the entry is available again');

  // By-id reading includes archived entries; getAsOf keeps that contract and does not apply archived gaps.
  const byIdInsideGap = await h.get({ id: h.id, asOf: at(T2 + 500) });
  assert.equal(byIdInsideGap.value.entry?.revision, 2);

  // A second archive cycle records another gap; both are respected and the time between them is available.
  h.clock.now = T4;
  h.store.archive(h.id, true, { actor: 'panel' });
  h.clock.now = T5;
  h.store.archive(h.id, false, { actor: 'panel' });
  assert.deepEqual(h.gaps().map((g) => [g.kind, g.startAt, g.endAt]), [['archived', T2, T3], ['archived', T4, T5]]);
  assert.equal((await h.recall({ query: KEY, asOf: at(T2 + 500) })).value.total, 0);
  assert.equal((await h.recall({ query: KEY, asOf: at(T4 + 500) })).value.total, 0);
  assert.equal((await h.recall({ query: KEY, asOf: at(T1 + 1000) })).value.total, 1);
  assert.equal((await h.recall({ query: KEY, asOf: at(T3 + 1000) })).value.total, 1, 'between the two archive cycles the entry was available');
});

test('several deletion cycles are each recorded; empty gaps record nothing; purge removes the history', async (t) => {
  const h = harness(t);
  const T2 = T0 + 2 * H;
  const T3 = T0 + 3 * H;
  const T4 = T0 + 4 * H;
  const T5 = T0 + 5 * H;
  const T6 = T0 + 6 * H;
  // Restore/unarchive on an entry that is not absent: nothing was absent, so nothing is recorded.
  h.store.forget(h.id, { mode: 'restore', actor: 'panel' });
  h.store.archive(h.id, false, { actor: 'panel' });
  assert.deepEqual(h.gaps(), []);

  // Delete twice without restoring: the original start is kept, so the gap is [T2, T4) and not shortened to [T3, T4).
  h.clock.now = T2;
  h.store.forget(h.id, { mode: 'soft', actor: 'panel' });
  h.clock.now = T3;
  h.store.forget(h.id, { mode: 'soft', actor: 'panel' });
  h.clock.now = T4;
  h.store.forget(h.id, { mode: 'restore', actor: 'panel' });
  assert.deepEqual(h.gaps().map((g) => [g.kind, g.startAt, g.endAt]), [['deleted', T2, T4]]);

  // Second cycle.
  h.clock.now = T5;
  h.store.forget(h.id, { mode: 'soft', actor: 'panel' });
  h.clock.now = T6;
  h.store.forget(h.id, { mode: 'restore', actor: 'panel' });
  assert.deepEqual(h.gaps().map((g) => [g.kind, g.startAt, g.endAt]), [['deleted', T2, T4], ['deleted', T5, T6]]);
  assert.equal(h.store.getAsOf(h.id, T2 + 1).entry, undefined);
  assert.equal(h.store.getAsOf(h.id, T3 + 1).entry, undefined, 'the repeat soft delete did not shorten the first gap');
  assert.equal(h.store.getAsOf(h.id, T4 + 1).entry?.revision, 2, 'between the cycles the entry was current');
  assert.equal(h.store.getAsOf(h.id, T5 + 1).entry, undefined);
  assert.equal(h.store.getAsOf(h.id, T6).entry?.revision, 2, 'end is exclusive');

  // Zero-length gap: delete and restore at the same instant records nothing.
  const other = h.store.write({ ...h.fields, class: 'episode', trustSource: 'user', title: '零长度缺席探针', body: '正文。', evidence: 'e' });
  h.clock.now = T6 + 1000;
  h.store.forget(other.entry.id, { mode: 'soft', actor: 'panel' });
  h.store.forget(other.entry.id, { mode: 'restore', actor: 'panel' });
  assert.deepEqual(h.gaps(other.entry.id), []);

  // Purge removes the intervals along with the entry.
  h.store.forget(h.id, { mode: 'purge', confirm: h.id, actor: 'panel', reason: 'probe purge' });
  assert.equal(h.gaps().length, 0, 'purge leaves no absence rows behind');
  assert.equal(h.store.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE id = ?').get(h.id).n, 0);
  assert.equal(h.store.stats().schemaVersion, 23);
});

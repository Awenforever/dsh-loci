import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { registerCommands } from '../../src/host/commands.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 311 (8.6.256) — stats() counts stored revision rows in the requested scopes, like every other counter it returns.
 *
 * Observed on the 8.6.255 source (temporary Store probe, two workspace scopes A and B): A held a1 (revision 1, reworded
 * to revision 2) and a2 (revision 1) = 3 stored rows; B held b1 = 1 row; the table held 4 rows. `stats()` (whole store)
 * returned revisions 4 / heads 3; `stats({scopeKeys:[A]})` returned revisions 4 (expected 3) / heads 2; scope B returned
 * revisions 4 (expected 1) / heads 1; an unknown scope returned revisions 4 / heads 0; an explicit empty scope returned
 * revisions 0 / heads 0. Every other counter (byStatus, byKind, byScope, live, withheld) already honoured the scope
 * filter and the empty branch returned 0, so the revision count alone was whole-database.
 *
 * Fix (comment notes 8.6.256 / round 311; only src/host/store/store.js changed): the revision count query is scoped
 * with the same `marks` / keys the other queries use — `SELECT COUNT(*) AS n FROM memory m WHERE 1=1${marks}` — while
 * omitted scopeKeys keeps the whole-database count. No schema/threshold/weight/tool-rule/tool-schema/storage-format or
 * live-config change.
 */
const BASE = { class: 'episode', trustSource: 'tool', status: 'active' };

function fixture(store, scopes) {
  const a = workspaceFields(scopes);
  const other = { scope: 'workspace', scopeKey: 'workspace:r311-other', scopeLabel: 'r311 other' };
  const write = (fields, title, body) => store.write({ ...BASE, ...fields, title, body, evidence: { quote: `${title} quote` } }).entry;
  const a1 = write(a, 'r311 A one', 'r311 A one body');
  const a2 = write(a, 'r311 A two', 'r311 A two body');
  const b1 = write(other, 'r311 B one', 'r311 B one body');
  store.update(a1.id, { body: 'r311 A one body reworded', change: 'wording' });
  return { a, other, a1, a2, b1 };
}

test('r311: stats() scopes its revision count to scopeKeys while omitted stays whole-store and an explicit empty scope stays 0/0', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, other, a1, a2, b1 } = fixture(store, scopes);
  assert.deepEqual([a1.revision, a2.revision, b1.revision], [1, 1, 1]);
  assert.equal(store.get(a1.id).entry.revision, 2, 'A holds three stored revision rows in total');

  const all = store.stats();
  assert.equal(all.revisions, 4, 'whole store: 2 rows for a1 + a2 + b1');
  assert.equal(all.heads, 3);
  assert.equal(all.live, 3);

  const scopedA = store.stats({ scopeKeys: [a.scopeKey] });
  assert.equal(scopedA.revisions, 3, 'scope A: a1 revision 1 + a1 revision 2 + a2 revision 1');
  assert.equal(scopedA.heads, 2);
  assert.equal(scopedA.live, 2);
  assert.deepEqual(scopedA.byStatus, { active: 2 });
  assert.deepEqual(scopedA.byKind, { episode: 2 });
  assert.deepEqual(scopedA.byScope, { workspace: 2 });

  const scopedB = store.stats({ scopeKeys: [other.scopeKey] });
  assert.equal(scopedB.revisions, 1, 'scope B: one row');
  assert.equal(scopedB.heads, 1);
  assert.equal(scopedB.live, 1);

  const both = store.stats({ scopeKeys: [a.scopeKey, other.scopeKey] });
  assert.equal(both.revisions, 4);
  assert.equal(both.heads, 3);

  const unknown = store.stats({ scopeKeys: ['workspace:r311-unknown'] });
  assert.equal(unknown.revisions, 0, 'an unknown scope reports 0 revisions, not the whole database');
  assert.equal(unknown.heads, 0);
  assert.equal(unknown.live, 0);
  assert.deepEqual(unknown.byStatus, {});

  const empty = store.stats({ scopeKeys: [] });
  assert.equal(empty.revisions, 0);
  assert.equal(empty.heads, 0);
});

test('r311: revision rows superseded by a merge or removed by purge are counted inside their scope only', (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const { a, other, a1, a2, b1 } = fixture(store, scopes);
  // Merge a2 into a1 inside scope A: the target gains one revision row (4 in A: a1 r1, r2, a2 r1, a1 r3) and A's source
  // is superseded; B's revision count must not move.
  store.merge({ targetId: a1.id, sourceIds: [a2.id], reason: 'r311 merge', body: 'r311 A one merged body', change: 'claim' });
  assert.equal(store.stats({ scopeKeys: [a.scopeKey] }).revisions, 4, 'merge adds one target revision row in A');
  assert.equal(store.stats({ scopeKeys: [other.scopeKey] }).revisions, 1, 'B untouched by A merge');
  assert.equal(store.stats().revisions, 5, 'whole store now has 4 + 1 rows');

  // Purge a1 (the merged target chain: r1, r2, r3 rows) — only A's stored revision rows drop.
  store.forget(a1.id, { mode: 'purge', confirm: a1.id, reason: 'r311 purge', actor: 'panel' });
  assert.equal(store.stats({ scopeKeys: [a.scopeKey] }).revisions, 1, 'only a2 revision 1 remains in A');
  assert.equal(store.stats({ scopeKeys: [other.scopeKey] }).revisions, 1, 'B untouched by A purge');
  assert.equal(store.stats().revisions, 2, 'whole store: a2 row + b1 row');
  assert.equal(store.get(b1.id).entry.revision, 1);
});

test('r311: /loci stats reports the conversation scope revision count, not every project', async (t) => {
  const opened = openTestStore(t);
  const defs = [];
  const ctx = { get: (name) => (name === 'commands' ? { register: (def) => { defs.push(def); return () => {}; } } : undefined) };
  const dispose = registerCommands(ctx, { store: opened.store, paths: opened.paths, config: (key) => DEFAULTS[key], log: undefined });
  t.after(() => dispose());
  const def = defs.find((d) => d.name === 'loci');
  assert.ok(def, '/loci command registered');
  fixture(opened.store, opened.scopes);
  const agent = { session: { id: 'session-r311-cmd', header: { cwd: opened.home } } };
  const res = await def.handler({ rawInput: 'stats', agent });
  assert.equal(res.kind, 'success', res.text);
  const lines = res.text.split('\n');
  const schemaLine = lines.find((l) => l.startsWith('schema v23 · index rev ')) ?? '';
  assert.ok(schemaLine.includes('· 3 revisions ·'), `expected only scope A's 3 revision rows in:\n${res.text}`);
  assert.equal(schemaLine.includes('· 4 revisions ·'), false, 'must not report the other workspace row');
  assert.ok(lines.includes('status: active=2'), res.text);
  assert.ok(lines.includes('class: episode=2'), res.text);
});

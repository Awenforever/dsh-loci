import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CONFIRM_ALL } from '../../src/host/store/store.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 296 (8.6.241) — forget-all: skip closed superseded chains in soft mode, and scope-filter by the current head.
 *
 * Observed on the 8.6.240 source (temporary Store probes):
 * 1) forgetAll({ confirm: CONFIRM_ALL }) walked allHeadIds() and called forget(id, { mode: 'soft' }) for each. Since
 *    8.6.238 forget() refuses soft delete on a superseded head, so one merged-away source made the whole soft
 *    forget-all abort halfway (target already deleted, other entries still active, no audit line).
 * 2) The scope-limited branch selected DISTINCT id FROM memory WHERE scope_key = ? over every revision. update() can
 *    move an entry to another scopeKey, so a forget-all on the old scope still deleted (and counted) entries that had
 *    already moved out.
 * The fix reads candidate ids from the current head's scope_key and, for soft mode only, filters superseded heads
 * out; purge still clears every chain including superseded ones.
 */
test('r296: soft forget-all skips superseded heads and finishes every active entry with one audit line', (t) => {
  const { store, scopes } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active', evidence: { quote: 'r296 probe' } };
  const write = (title, body) => store.write({ ...base, title, body }).entry;
  const target = write('r296 merge target', 'r296 target body');
  const source = write('r296 merge source', 'r296 source body');
  const other = write('r296 other', 'r296 other body');
  store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r296 fixture' });
  assert.equal(store.get(source.id).entry.status, 'superseded');

  const result = store.forgetAll({ confirm: CONFIRM_ALL, actor: 'panel' });
  assert.equal(result.count, 2, 'only the two deletable heads are counted');
  assert.equal(result.mode, 'soft');
  assert.equal(store.get(target.id).entry.status, 'deleted');
  assert.equal(store.get(other.id).entry.status, 'deleted');
  assert.equal(store.get(source.id).entry.status, 'superseded', 'the closed superseded chain is left as history');
  assert.equal(
    Number(store.db.prepare("SELECT COUNT(*) AS n FROM memory_head WHERE status = 'deleted'").get().n),
    2,
  );
  const allSoft = store.audit.tail(200).filter((line) => line.event === 'delete' && line.mode === 'all:soft');
  assert.equal(allSoft.length, 1, 'the bulk call wrote its audit line');
  assert.equal(allSoft[0].count, 2);

  // A single soft forget on the superseded source is still refused (the bulk path skips it instead of aborting).
  assert.throws(() => store.forget(source.id, { actor: 'panel' }), /memory not found/);
  assert.equal(store.get(source.id).entry.status, 'superseded');
});

test('r296: purge forget-all still clears every chain including superseded heads', (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active', evidence: { quote: 'r296 probe' } };
  const write = (title, body) => store.write({ ...base, title, body }).entry;
  const target = write('r296 purge target', 'r296 purge target body');
  const source = write('r296 purge source', 'r296 purge source body');
  store.merge({ targetId: target.id, sourceIds: [source.id], reason: 'r296 fixture' });
  assert.equal(store.allHeadIds().length, 2);
  const result = store.forgetAll({ confirm: CONFIRM_ALL, mode: 'purge', actor: 'panel' });
  assert.equal(result.count, 2);
  assert.equal(store.allHeadIds().length, 0, 'the superseded chain is purged too');
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memory').get().n, 0);
});

test('r296: scope-limited forget-all follows the current head scope, not every historical revision', (t) => {
  const { store } = openTestStore(t);
  const base = { scope: 'workspace', class: 'episode', trustSource: 'user', status: 'active', evidence: { quote: 'r296 probe' } };
  const scopeA = { ...base, scopeKey: 'workspace:r296-A', scopeLabel: 'r296 A' };
  const scopeB = { ...base, scopeKey: 'workspace:r296-B', scopeLabel: 'r296 B' };
  const moved = store.write({ ...scopeA, title: 'r296 moved entry', body: 'r296 moved body' }).entry;
  store.update(moved.id, { scope: 'workspace', scopeKey: scopeB.scopeKey, scopeLabel: scopeB.scopeLabel }, { actor: 'probe' });
  assert.equal(store.get(moved.id).entry.scopeKey, scopeB.scopeKey);

  const empty = store.forgetAll({ confirm: 'forget workspace:r296-A', scopeKey: scopeA.scopeKey, actor: 'panel' });
  assert.equal(empty.count, 0, 'the entry moved out of scope A, so scope A has nothing to forget');
  assert.equal(store.get(moved.id).entry.status, 'active', 'the moved entry survives a forget-all on its old scope');

  const staysA = store.write({ ...scopeA, title: 'r296 stays A', body: 'r296 stays A body' }).entry;
  const onlyA = store.forgetAll({ confirm: 'forget workspace:r296-A', scopeKey: scopeA.scopeKey, actor: 'panel' });
  assert.equal(onlyA.count, 1);
  assert.equal(store.get(staysA.id).entry.status, 'deleted');
  assert.equal(store.get(moved.id).entry.status, 'active', 'the entry now living in scope B is untouched');
});

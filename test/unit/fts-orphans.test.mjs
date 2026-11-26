import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * The 2026-11-26 incident left 119 FTS rows whose ord no longer existed in `memory`. The next write reused ord 64, collided with the FTS
 * primary key and rolled back the whole transaction — every loci_record returned a bare "constraint failed". The index is derived data;
 * a write must repair the stale row instead of dying on it, and maintenance must rebuild when the index is over-full.
 */

const entry = (scopes, title, body) => ({
  ...workspaceFields(scopes),
  class: 'episode',
  trustSource: 'user',
  title,
  body,
});

test('a write replaces an orphan FTS row that owns the next ord', (t) => {
  const { store, scopes } = openTestStore(t);
  store.write(entry(scopes, '第一条', '正文一。'));
  const nextOrd = Number(
    store.db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'memory'").get().seq,
  ) + 1;
  // The shape of the incident: an FTS row at the next ord with no memory row behind it.
  store.db.prepare('INSERT INTO memory_fts (rowid, tokens) VALUES (?, ?)').run(nextOrd, 'orphan');
  assert.equal(store.indexCoverage().orphans, 1);

  assert.doesNotThrow(() => store.write(entry(scopes, '第二条', '正文二。')));
  const coverage = store.indexCoverage();
  assert.equal(coverage.orphans, 0, 'the write must replace the stale row, not leave it');
  assert.equal(coverage.missing, 0);
  assert.equal(coverage.memory, coverage.fts, 'every revision has exactly one FTS row');
});

test('maintenance rebuilds an over-full index', (t) => {
  const { store, scopes } = openTestStore(t);
  store.write(entry(scopes, '唯一一条', '正文。'));
  store.db.prepare('INSERT INTO memory_fts (rowid, tokens) VALUES (?, ?)').run(999, 'stale');
  assert.equal(store.indexCoverage().orphans, 1);

  const summary = store.maintenance();
  assert.equal(summary.reindexed, true, 'orphans are a reason to rebuild, not a healthy count');
  assert.equal(store.indexCoverage().orphans, 0);
  assert.equal(store.indexCoverage().missing, 0);
});

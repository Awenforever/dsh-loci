import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../src/host/store/search.js';
import { vectorToBlob } from '../../src/host/store/embedding.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 308 (8.6.253) — vector re-rank scores the candidate revision's own embedding, not every revision of its id.
 *
 * vectorCandidates() re-ranked lexically-found candidates with `SELECT e.ord, e.vec, m.id FROM embedding e JOIN
 * memory m ON m.ord = e.ord WHERE e.model = ? AND m.id IN (ids)`. A wording/claim update keeps the superseded
 * revision row and its embedding in the table, so that query returned the embedding of the OLD revision (whose id is
 * the same) for a candidate that is now the NEW head. Scores were written only when `score >= minScore`, so the old
 * embedding's passing score stayed in the map even when the new head's own embedding did not reach minScore.
 * Observed before the fix (temporary Store probe; stub channel mapping words to 3-D topical buckets; rev1
 * "omega rollout canary plan" embedding [1,0,0]; after update(change:'claim') to "omega budget cost plan" rev2 embedding
 * [0,0,1]): search('rollout canary omega') on the current head returned {total:1, hit channels ['vector']} — admitted
 * only through the superseded revision's embedding — while the vector-only path returned 0 for the same head.
 *
 * Fix (comment notes 8.6.253 / round 308; only src/host/store/search.js changed): the re-rank branch receives the
 * candidate rows and selects embeddings by the candidate row's exact ord (`e.ord IN (ords)`), so a present-time
 * candidate is scored by its current head's embedding only and an as-of candidate by the historical revision's own
 * embedding. The vector-only path (ids empty) is unchanged.
 */
const BUCKETS = [
  ['deploy', 'rollout', 'canary', '灰度', '上线', '发版'],
  ['rollback', 'revert', '回滚', '撤销'],
  ['cost', 'budget', '花费', '预算'],
];
const channel = {
  model: 'stub-vec',
  minScore: 0.6,
  available: () => true,
  embed: async (texts) => texts.map((text) => BUCKETS.map((words) => (words.some((word) => String(text).toLowerCase().includes(word)) ? 1 : 0))),
};
function addVector(store, id, revision, vector) {
  const row = store.db.prepare('SELECT ord FROM memory WHERE id = ? AND revision = ?').get(id, revision);
  assert.ok(row, `memory row ${id}@${revision} must exist`);
  store.db
    .prepare('INSERT OR REPLACE INTO embedding (ord, model, dim, vec, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(Number(row.ord), channel.model, vector.length, vectorToBlob(Float32Array.from(vector)), Date.now());
}

test('r308: a present-time candidate is not admitted by the superseded revision\'s embedding', async (t) => {
  const clock = { now: Date.UTC(2026, 10, 1, 12, 0, 0) };
  const { store, scopes } = openTestStore(t, {}, { now: () => clock.now });
  const fields = workspaceFields(scopes);
  const base = { ...fields, class: 'episode', trustSource: 'tool', status: 'active', evidence: { quote: 'probe r308' } };
  const entry = store.write({ ...base, title: 'omega rollout canary plan', body: 'omega rollout canary deploy plan' }).entry;
  addVector(store, entry.id, 1, [1, 0, 0]);
  const fresh = await search(store, { query: 'rollout canary omega', scopeKeys: [fields.scopeKey], limit: 10, channel });
  assert.equal(fresh.total, 1, 'the current revision is found through its own embedding');
  assert.ok(fresh.hits[0].channels.includes('vector'), 'and reports the vector channel');

  clock.now += 1000;
  store.update(entry.id, { title: 'omega budget cost plan', body: 'omega budget cost plan', change: 'claim', expectedRevision: 1 });
  addVector(store, entry.id, 2, [0, 0, 1]);
  const stale = await search(store, { query: 'rollout canary omega', scopeKeys: [fields.scopeKey], limit: 10, channel });
  assert.equal(stale.total, 0, 'the new head is scored only by its own embedding, not the superseded revision\'s');
  assert.equal(stale.hits.length, 0);
});

test('r308: an as-of query still re-ranks the historical revision with that revision\'s own embedding', async (t) => {
  const clock = { now: Date.UTC(2026, 10, 1, 12, 0, 0) };
  const { store, scopes } = openTestStore(t, {}, { now: () => clock.now });
  const fields = workspaceFields(scopes);
  const base = { ...fields, class: 'episode', trustSource: 'tool', status: 'active', evidence: { quote: 'probe r308' } };
  const entry = store.write({ ...base, title: 'omega rollout canary plan', body: 'omega rollout canary deploy plan' }).entry;
  addVector(store, entry.id, 1, [1, 0, 0]);
  const during = clock.now + 500;
  clock.now += 1000;
  store.update(entry.id, { title: 'omega budget cost plan', body: 'omega budget cost plan', change: 'claim', expectedRevision: 1 });
  addVector(store, entry.id, 2, [0, 0, 1]);

  // rev1 contains only "rollout" of this query's three words: lexical evidence is 1/3 (not admitted), so the hit can
  // only come from the vector channel — which must use rev1's own embedding [1,0,0] because the as-of row is rev1.
  const asOf = await search(store, { query: 'rollout zeta theta', scopeKeys: [fields.scopeKey], asOf: during, limit: 10, channel });
  assert.equal(asOf.total, 1, 'the historical revision is found at its own instant');
  assert.equal(asOf.hits[0].revision, 1);
  assert.deepEqual(asOf.hits[0].channels, ['vector'], 'admitted through the historical revision\'s own embedding');
  const present = await search(store, { query: 'rollout zeta theta', scopeKeys: [fields.scopeKey], limit: 10, channel });
  assert.equal(present.total, 0, 'present time does not reach back to the superseded revision\'s vector');
});

test('r308: a fresh head whose embedding matches the query is found through the vector channel and backfill fixes the score', async (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const base = { ...fields, class: 'episode', trustSource: 'tool', status: 'active', evidence: { quote: 'probe r308' } };
  const entry = store.write({ ...base, title: 'omega budget cost plan', body: 'omega budget cost plan' }).entry;
  addVector(store, entry.id, 1, [0, 0, 1]);
  const hit = await search(store, { query: 'budget zeta theta', scopeKeys: [fields.scopeKey], limit: 10, channel });
  assert.equal(hit.total, 1, 'the head\'s own [0,0,1] embedding matches the budget query');
  assert.deepEqual(hit.hits[0].channels, ['vector']);
  const miss = await search(store, { query: 'rollout zeta theta', scopeKeys: [fields.scopeKey], limit: 10, channel });
  assert.equal(miss.total, 0, 'a different topic does not match');
});

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { Store } from '../../src/host/store/store.js';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 309 (8.6.254) — backfillEmbeddings() treats a row embedded under another model as missing and re-embeds it.
 *
 * The embedding table is keyed by ord and carries a single model per row (`embedding(ord PRIMARY KEY, model, dim, vec,
 * created_at)`). backfillEmbeddings() selected `LEFT JOIN embedding e ON e.ord = m.ord WHERE e.ord IS NULL ...`, i.e.
 * any embedding row satisfied the join regardless of its model, while vector retrieval filters `e.model = ?` with the
 * configured model. After vectorModel changed, every old row still occupied its ord: backfill reported added 0 and
 * retrieval found no vectors at all. Observed before the fix (temporary store probe with a stub embedding server;
 * entry 「发布必须先灰度」, bodies about 灰度): with vectorModel model-a backfill {added:1, skipped:false} and the
 * embedding row was {ord:1, model:'model-a', dim:3}; search('rollout canary first?') returned {total:1,
 * channels:['vector']}. Reopening the same store with vectorModel model-b: backfill {added:0, skipped:false}, the
 * embedding row stayed model-a, and the same search returned {total:0, channels:[]}.
 *
 * Fix (comment notes 8.6.254 / round 309; only src/host/store/store.js): the missing check joins on the configured
 * model too — `LEFT JOIN embedding e ON e.ord = m.ord AND e.model = ?` bound to this.embedding.model — so a row
 * embedded under another model counts as missing and is re-embedded (INSERT OR REPLACE overwrites it). A row already
 * embedded under the current model is still skipped (backfill stays idempotent).
 */
const BUCKETS = [
  ['deploy', 'rollout', 'canary', '灰度', '上线', '发版'],
  ['rollback', 'revert', '回滚', '撤销'],
  ['cost', 'budget', '花费', '预算'],
];
function embed(text) {
  const value = String(text).toLowerCase();
  return BUCKETS.map((words) => (words.some((word) => value.includes(word)) ? 1 : 0));
}
async function withStubServer(t) {
  const state = { requests: 0 };
  const server = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk) => {
      body += chunk;
    });
    request.on('end', () => {
      const parsed = JSON.parse(body || '{}');
      const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
      state.requests += 1;
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ data: inputs.map((text, index) => ({ index, embedding: embed(text) })) }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  t.after(() => new Promise((resolve) => server.close(resolve)));
  return { endpoint: `http://127.0.0.1:${port}/v1/embeddings`, state };
}
function reopen(t, opened, model, endpoint) {
  const config = effectiveConfig({
    home: opened.home,
    vectorMode: 'http',
    vectorEndpoint: endpoint,
    vectorModel: model,
    vectorMinScore: 0.5,
  });
  const store = new Store({
    memoryRoot: opened.root,
    paths: opened.paths,
    config,
    live: (key) => config[key],
    pluginVersion: '1.0.0',
  });
  t.after(() => store.close());
  return store;
}
test('r309: after vectorModel changes, backfill re-embeds the stale rows under the new model and the vector channel works again', async (t) => {
  const { endpoint, state } = await withStubServer(t);
  const opened = openTestStore(t, { vectorMode: 'http', vectorEndpoint: endpoint, vectorModel: 'model-a', vectorMinScore: 0.5 });
  const fields = workspaceFields(opened.scopes);
  const entry = opened.store.write({
    ...fields,
    class: 'episode',
    trustSource: 'tool',
    status: 'active',
    title: '发布必须先灰度',
    body: '发布流程先灰度再全量。',
  }).entry;
  const first = await opened.store.backfillEmbeddings();
  assert.deepEqual(first, { added: 1, skipped: false });
  const rowA = opened.store.db.prepare('SELECT ord, model FROM embedding').all();
  assert.deepEqual(rowA.map((row) => row.model), ['model-a']);
  const foundA = await search(opened.store, { query: 'rollout canary first?', scopeKeys: [fields.scopeKey], limit: 5, detail: 'snippet' });
  assert.equal(foundA.total, 1);
  assert.ok(foundA.channels.includes('vector'));
  opened.store.close();

  const next = reopen(t, opened, 'model-b', endpoint);
  const second = await next.backfillEmbeddings();
  assert.deepEqual(second, { added: 1, skipped: false }, 'the model-a row counts as missing under model-b');
  const rowB = next.db.prepare('SELECT ord, model FROM embedding').all();
  assert.deepEqual(rowB.map((row) => row.model), ['model-b'], 'the row is overwritten with the configured model');
  assert.equal(rowB[0].ord, rowA[0].ord, 'same ord, replaced in place');
  const foundB = await search(next, { query: 'rollout canary first?', scopeKeys: [fields.scopeKey], limit: 5, detail: 'snippet' });
  assert.equal(foundB.total, 1, 'the vector channel finds the entry again');
  assert.ok(foundB.channels.includes('vector'));
  assert.equal(entry.id, foundB.hits[0].id);
  assert.ok(state.requests >= 4, 'both backfills and both queries embedded text');
  next.close();
});

test('r309: a second backfill under the same model is a no-op, and only rows of another model are re-embedded', async (t) => {
  const { endpoint } = await withStubServer(t);
  const opened = openTestStore(t, { vectorMode: 'http', vectorEndpoint: endpoint, vectorModel: 'model-a', vectorMinScore: 0.5 });
  const fields = workspaceFields(opened.scopes);
  opened.store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title: '部署一', body: '发布上线部署' });
  opened.store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title: '部署二', body: '预算花费成本' });
  const first = await opened.store.backfillEmbeddings();
  assert.equal(first.added, 2);
  const again = await opened.store.backfillEmbeddings();
  assert.deepEqual(again, { added: 0, skipped: false }, 'rows already embedded with the configured model are skipped');
  const rows = opened.store.db.prepare('SELECT ord, model FROM embedding ORDER BY ord').all();
  assert.equal(rows.length, 2);

  // One row (the second) was embedded under an older model: only that row is missing under model-a.
  opened.store.db.prepare('UPDATE embedding SET model = ? WHERE ord = ?').run('legacy-model', rows[1].ord);
  const mixed = await opened.store.backfillEmbeddings();
  assert.deepEqual(mixed, { added: 1, skipped: false }, 'only the other-model row is re-embedded');
  const after = opened.store.db.prepare('SELECT ord, model FROM embedding ORDER BY ord').all();
  assert.deepEqual(after.map((row) => row.model), ['model-a', 'model-a']);
  assert.equal(after[1].ord, rows[1].ord);
});

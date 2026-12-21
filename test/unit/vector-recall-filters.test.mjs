import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { search } from '../../src/host/store/search.js';
import { vectorToBlob } from '../../src/host/store/embedding.js';
import { openTestStore, workspaceFields, fakeExec } from '../helpers.mjs';

/**
 * Round 51 review finding H1 — vector-only recall must obey the same filters and revision selection as every other
 * channel. The old vector fallback had its own WHERE (scope_key + memory_head active) and re-selected partial rows by
 * id, so within/excluding, class, archive, quarantine and as-of were bypassed and hits came back with revision NaN /
 * class null / status undefined. The fix makes the fallback query go through filterSql and selects the full row shape.
 * These tests use a deterministic stub embedding channel (no model, no HTTP) and insert vectors into the throwaway DB.
 */

const VEC = [1, 0, 0];
const channel = { model: 'stub-vec', minScore: 0, available: () => true, embed: async (texts) => texts.map(() => [...VEC]) };

function addVector(store, id, revision = 1) {
  const row = store.db.prepare('SELECT ord FROM memory WHERE id = ? AND revision = ?').get(id, revision);
  assert.ok(row, `memory row ${id}@${revision} must exist`);
  const vec = new Float32Array(VEC);
  store.db
    .prepare('INSERT OR REPLACE INTO embedding (ord, model, dim, vec, created_at) VALUES (?, ?, ?, ?, ?)')
    .run(Number(row.ord), channel.model, VEC.length, vectorToBlob(vec), Date.now());
}

async function seed(t) {
  const clock = { now: Date.UTC(2026, 10, 1, 12, 0, 0) };
  const opened = openTestStore(t, {}, { now: () => clock.now });
  const defs = createTools({ store: opened.store, config: (k) => DEFAULTS[k], log: undefined });
  const tools = Object.fromEntries(defs.map((d) => [d.name, d]));
  const fields = workspaceFields(opened.scopes);
  const record = async (sessionId, args) => {
    const value = await tools.loci_record.execute(args, fakeExec(sessionId, opened.home));
    return value.entry;
  };
  const a = await record('session-vec-a', {
    class: 'episode', title: '向量检索 甲', body: '向量检索 甲 正文',
    situation: '排查甲', attempt: '尝试甲', outcome: '结果甲', next: '下次甲', evidence: 'evidence a', sessionTitle: '向量甲',
  });
  const b = await record('session-vec-b', {
    class: 'boundary', strength: 'hard', constraint: '向量检索边界必须保留', title: '向量检索 乙', body: '向量检索 乙 正文', evidence: 'evidence b', sessionTitle: '向量乙',
  });
  const c = await record('session-vec-c', {
    class: 'procedure', title: '向量检索 丙', body: '向量检索 丙 正文', goal: '验证向量过滤', steps: ['先查配置', '再查日志'], verifyCmd: 'node --version', outcomeKey: '过滤验证通过', evidence: 'evidence c', sessionTitle: '向量丙',
  });
  for (const e of [a, b, c]) addVector(opened.store, e.id);
  const ask = (extra = {}) =>
    search(opened.store, {
      query: 'deploy', // shares no lexical token with the Chinese entries: only the vector channel can recall them
      scopeKeys: [fields.scopeKey], statuses: ['active'], limit: 10, detail: 'snippet', now: clock.now,
      channel, sessionId: 'session-vec-reader', scopeKey: fields.scopeKey, ...extra,
    });
  return { opened, store: opened.store, clock, tools, fields, a, b, c, ask };
}

test('vector-only recall honours provenance, class, archive and quarantine filters and hydrates the real row', async (t) => {
  const h = await seed(t);
  const base = await h.ask();
  assert.equal(base.total, 3, 'baseline vector-only recall finds all three embedded entries');
  assert.deepEqual(new Set(base.hits.map((hit) => hit.id)), new Set([h.a.id, h.b.id, h.c.id]));
  assert.ok(base.channels.includes('vector'));
  for (const hit of base.hits) {
    assert.equal(typeof hit.revision, 'number', 'revision must be hydrated, not NaN');
    assert.equal(hit.revision, 1);
    assert.equal(typeof hit.class, 'string', 'class must be hydrated, not null');
    assert.equal(hit.status, 'active', 'status must be hydrated, not undefined');
    assert.equal(typeof hit.scope, 'string');
    assert.ok(Array.isArray(hit.pathLabels) || Array.isArray(hit.path), 'provenance shape survives hydration');
  }

  const within = await h.ask({ within: [h.a.nodeId] });
  assert.deepEqual(within.hits.map((hit) => hit.id), [h.a.id], 'within keeps only the named session subtree');
  const excluding = await h.ask({ excluding: [h.b.nodeId] });
  assert.deepEqual(new Set(excluding.hits.map((hit) => hit.id)), new Set([h.a.id, h.c.id]), 'excluding removes the named subtree');
  const disjoint = await h.ask({ within: [h.a.nodeId], excluding: [h.a.nodeId] });
  assert.equal(disjoint.total, 0, 'within ∩ excluding of the same node is empty');

  const onlyBoundary = await h.ask({ classes: ['boundary'] });
  assert.equal(onlyBoundary.total, 1);
  assert.deepEqual(onlyBoundary.hits.map((hit) => hit.id), [h.b.id]);
  assert.equal(onlyBoundary.hits[0].class, 'boundary');

  h.store.db.prepare("UPDATE memory SET flags = ? WHERE id = ? AND revision = 1").run('["instruction-like"]', h.c.id);
  const gated = await h.ask();
  assert.deepEqual(new Set(gated.hits.map((hit) => hit.id)), new Set([h.a.id, h.b.id]), 'quarantined entry is withheld from vector-only recall too');
  assert.equal(gated.withheld, 1);
  const withQuarantined = await h.ask({ includeQuarantined: true });
  assert.equal(withQuarantined.total, 3);

  h.store.archive(h.b.id, true);
  const archived = await h.ask();
  assert.deepEqual(archived.hits.map((hit) => hit.id), [h.a.id], 'archived entry is out of the way for vector-only recall');
});

test('vector-only recall with asOf selects the historical revision (never the present head)', async (t) => {
  const clock = { now: Date.UTC(2026, 10, 1, 12, 0, 0) };
  const T0 = clock.now;
  const T1 = T0 + 3_600_000;
  const opened = openTestStore(t, {}, { now: () => clock.now });
  const defs = createTools({ store: opened.store, config: (k) => DEFAULTS[k], log: undefined });
  const tools = Object.fromEntries(defs.map((d) => [d.name, d]));
  const fields = workspaceFields(opened.scopes);
  const first = await tools.loci_record.execute(
    {
      class: 'episode', title: '向量时间线 第一版', body: '向量时间线 第一版正文',
      situation: '排查', attempt: '尝试', outcome: '结果', next: '下次', evidence: 'first evidence',
    },
    fakeExec('session-vec-history', opened.home),
  );
  const id = first.entry.id;
  clock.now = T1;
  opened.store.update(id, { title: '向量时间线 第二版', body: '向量时间线 第二版正文', evidence: 'second evidence' });
  addVector(opened.store, id, 1);
  addVector(opened.store, id, 2);
  const ask = (asOf) =>
    search(opened.store, {
      query: 'deploy', scopeKeys: [fields.scopeKey], statuses: ['active'], limit: 10, detail: 'snippet',
      now: clock.now, asOf, channel, sessionId: 'session-vec-reader', scopeKey: fields.scopeKey,
    });

  const before = await ask(T0 + 60_000);
  assert.equal(before.total, 1);
  assert.equal(before.hits[0].id, id);
  assert.equal(before.hits[0].revision, 1, 'as-of vector recall returns the revision current then');
  assert.equal(before.hits[0].title, '向量时间线 第一版');
  assert.ok(before.hits[0].snippet.includes('第一版正文'));
  assert.equal(before.hits[0].status, 'superseded', 'the stored status of the historical row is a real value, not undefined');

  const after = await ask(T1 + 60_000);
  assert.equal(after.total, 1);
  assert.equal(after.hits[0].revision, 2);
  assert.equal(after.hits[0].title, '向量时间线 第二版');
  assert.ok(after.hits[0].snippet.includes('第二版正文'));
  assert.equal(after.hits[0].status, 'active');
});

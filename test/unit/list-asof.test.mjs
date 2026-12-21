import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 64 — review finding F9: `GET /api/loci/list?asOf=…` ignored `asOf` whenever the query was empty. The panel's
 * index listing (and anything else that lists without a search term) returned the present head even though the caller
 * asked for a past instant. `store.list({ asOf })` now uses the same temporal predicate as search() — recorded by then,
 * event-time interval covering the instant, not deleted by then and not inside a recorded deleted gap (schema v23) — and
 * skips the present-lifecycle `statuses` filter, because a revision closed by a later edit was the current one then.
 */

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const H = 3_600_000;
const T1 = T0 + H;
const at = (ms) => new Date(ms).toISOString();

function mount(store, version = '8.6.22') {
  const routes = new Map();
  const ctx = { get: (name) => (name === 'connection' ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } } : undefined) };
  registerApiRoutes(ctx, { store, paths: {}, config: effectiveConfig({}), log: undefined, updates: undefined, version });
  return async (path) => {
    const handler = routes.get('/api/loci/list');
    assert.ok(handler, 'list route mounted');
    const response = await handler(new Request('http://local' + path));
    return { status: response.status, body: await response.json() };
  };
}

function harness(t) {
  const clock = { now: T0 };
  const opened = openTestStore(t, {}, { now: () => clock.now });
  const fields = workspaceFields(opened.scopes);
  const V1_TITLE = '列表时间旅行第一版';
  const V1_BODY = '第一版正文：发布窗口周二。';
  const V2_TITLE = '列表时间旅行第二版';
  const V2_BODY = '第二版正文：发布窗口周三。';
  const first = opened.store.write({ ...fields, class: 'episode', trustSource: 'tool', title: V1_TITLE, body: V1_BODY, evidence: 'e1' });
  const boundary = opened.store.write({ ...fields, class: 'boundary', trustSource: 'tool', title: '列表时间旅行边界规则', body: '边界正文。', whenCondition: '列表时间旅行必须保留', evidence: 'e2' });
  clock.now = T1;
  opened.store.update(first.entry.id, { title: V2_TITLE, body: V2_BODY, evidence: 'e1 v2' });
  return { ...opened, clock, fields, first: first.entry, boundary: boundary.entry, V1_TITLE, V1_BODY, V2_TITLE, V2_BODY, list: mount(opened.store) };
}

test('store.list({ asOf }) lists the rows that were current then, honours kinds and paging, and hides deleted gaps', async (t) => {
  const h = harness(t);
  const keys = [h.fields.scopeKey];
  const titles = (result) => result.items.map((item) => item.title).sort();

  const present = h.store.list({ scopeKeys: keys, limit: 10, offset: 0 });
  assert.equal(present.total, 2);
  assert.deepEqual(titles(present), [h.boundary.title, h.V2_TITLE].sort(), 'present listing shows the current head');
  assert.equal('asOf' in present, false, 'a present listing keeps its exact shape');

  const before = h.store.list({ scopeKeys: keys, limit: 10, offset: 0, asOf: T0 + 60_000 });
  assert.equal(before.total, 2);
  assert.equal(before.asOf, T0 + 60_000);
  const old = before.items.find((item) => item.id === h.first.id);
  assert.equal(old.revision, 1, 'the historical revision is listed, not the head');
  assert.equal(old.title, h.V1_TITLE);
  assert.ok(old.snippet.startsWith('第一版正文'));
  assert.equal(old.status, 'superseded', 'the stored status stays what the row carries today');
  assert.equal(before.items.some((item) => item.title === h.V2_TITLE), false, 'the later wording did not exist yet');
  const boundary = before.items.find((item) => item.id === h.boundary.id);
  assert.equal(boundary.revision, 1, 'an untouched entry is listed at the same revision');

  const onlyBoundary = h.store.list({ scopeKeys: keys, limit: 10, offset: 0, asOf: T0 + 60_000, kinds: ['boundary'] });
  assert.equal(onlyBoundary.total, 1);
  assert.deepEqual(titles(onlyBoundary), [h.boundary.title]);

  const page = h.store.list({ scopeKeys: keys, limit: 1, offset: 1, asOf: T0 + 60_000 });
  assert.equal(page.total, 2);
  assert.equal(page.items.length, 1, 'paging still applies to the historical listing');

  const earlier = h.store.list({ scopeKeys: keys, limit: 10, offset: 0, asOf: T0 - 1 });
  assert.equal(earlier.total, 0);
  assert.deepEqual(earlier.items, []);

  const afterEdit = h.store.list({ scopeKeys: keys, limit: 10, offset: 0, asOf: T1 + 60_000 });
  const current = afterEdit.items.find((item) => item.id === h.first.id);
  assert.equal(current.revision, 2);
  assert.equal(current.title, h.V2_TITLE);
  assert.equal(current.status, 'active');

  // A restored soft deletion is a recorded gap (schema v23): the as-of listing must not show the entry inside it.
  const T2 = T0 + 2 * H;
  const T3 = T0 + 3 * H;
  h.clock.now = T2;
  h.store.forget(h.first.id, { mode: 'soft', actor: 'panel', reason: 'list asOf probe' });
  h.clock.now = T3;
  h.store.forget(h.first.id, { mode: 'restore', actor: 'panel' });
  const duringGap = h.store.list({ scopeKeys: keys, limit: 10, offset: 0, asOf: T2 + 1000 });
  assert.equal(duringGap.total, 1, 'only the boundary was current inside the deleted gap');
  assert.deepEqual(titles(duringGap), [h.boundary.title]);
  const afterRestore = h.store.list({ scopeKeys: keys, limit: 10, offset: 0, asOf: T3 });
  assert.equal(afterRestore.total, 2);
  assert.ok(afterRestore.items.some((item) => item.title === h.V2_TITLE));
});

test('GET /api/loci/list with an empty query honours asOf, refuses a bad instant, and keeps the present listing unchanged', async (t) => {
  const h = harness(t);
  const current = await h.list('/api/loci/list');
  assert.equal(current.status, 200);
  assert.equal(current.body.total, 2);
  assert.ok(current.body.items.some((item) => item.title === h.V2_TITLE));
  assert.equal('asOf' in current.body, false, 'the present listing response shape is unchanged');

  const past = await h.list(`/api/loci/list?asOf=${encodeURIComponent(at(T0 + 60_000))}`);
  assert.equal(past.status, 200);
  assert.equal(past.body.total, 2);
  assert.equal(past.body.asOf, T0 + 60_000);
  assert.ok(past.body.items.some((item) => item.title === h.V1_TITLE && item.revision === 1), 'empty-query list with asOf shows the past wording');
  assert.equal(past.body.items.some((item) => item.title === h.V2_TITLE), false, 'the present wording is not shown in a past listing');
  assert.equal(typeof past.body.hasMore, 'boolean');
  assert.ok(typeof past.body.limit === 'number' && typeof past.body.offset === 'number');

  const before = await h.list(`/api/loci/list?asOf=${encodeURIComponent(at(T0 - 1))}`);
  assert.equal(before.status, 200);
  assert.equal(before.body.total, 0);
  assert.deepEqual(before.body.items, []);

  const filtered = await h.list(`/api/loci/list?asOf=${encodeURIComponent(at(T0 + 60_000))}&kinds=boundary`);
  assert.equal(filtered.body.total, 1);
  assert.equal(filtered.body.items[0].title, h.boundary.title);

  const bad = await h.list('/api/loci/list?asOf=2026-02-30');
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, 'asOf must be an ISO 8601 date or timestamp');

  // A non-empty query still takes the search path, which already honoured asOf.
  const queried = await h.list(`/api/loci/list?q=${encodeURIComponent('列表时间旅行')}&asOf=${encodeURIComponent(at(T0 + 60_000))}`);
  assert.equal(queried.status, 200);
  assert.ok(Array.isArray(queried.body.hits));
  assert.ok(queried.body.hits.some((hit) => hit.id === h.first.id && hit.title === h.V1_TITLE), 'search path returns the historical title');

  // Restored deletion gap is honoured through the route too.
  const T2 = T0 + 2 * H;
  const T3 = T0 + 3 * H;
  h.clock.now = T2;
  h.store.forget(h.first.id, { mode: 'soft', actor: 'panel' });
  h.clock.now = T3;
  h.store.forget(h.first.id, { mode: 'restore', actor: 'panel' });
  const gap = await h.list(`/api/loci/list?asOf=${encodeURIComponent(at(T2 + 1000))}`);
  assert.equal(gap.body.total, 1);
  assert.equal(gap.body.items.some((item) => item.id === h.first.id), false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { runDoctor } from '../../src/host/doctor.js';
import { renderIndexBody, createIndexSection } from '../../src/host/inject/index-section.js';
import { createTools } from '../../src/host/tools/tools.js';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 290 (8.6.235) — two time-contract defects of the same family:
 *
 * 1) `loci_recall` dropped every row with a non-null `validTo`, including a future-valid entry that search already
 *    judged live (`valid_to > now`). Observed on the 8.6.234 source (throwaway mkdtemp store, real clock): one entry
 *    with validTo = now + 1h, one open entry and one expired entry produced search total 2 (future + open), list live
 *    total 2, indexEntries 2, but loci_recall returned total 2 / returned 1 and omitted the future-valid entry.
 *
 * 2) The Store constructor accepts a `now` hook, and list / stats / indexEntries read it, but search() defaulted to
 *    Date.now(), loci_recall passed now: Date.now(), doctor's recallable count bound Date.now(), and the index section
 *    renderers / API preview used Date.now(). On a Store built with now = () => T (T = real now - 30 days), an entry
 *    with validTo = T + 1h was live for list live (3), stats.live (3) and indexEntries (3), yet excluded by search
 *    (total 2), recall (returned 1), doctor's "available to loci_recall" count and the rendered section / preview.
 *
 * The fix makes the Store clock the default "now" for those surfaces and changes the recall guard to skip only a row
 * closed at that instant (`validTo <= now`).
 */
function execFor(home, sessionId = 'session-test') {
  return {
    agent: { session: { id: sessionId, header: { cwd: home, version: 4, isSeeded: false, createdAt: Date.now() } } },
    signal: { aborted: false },
  };
}

function toolsFor(store) {
  const config = effectiveConfig({});
  return Object.fromEntries(createTools({ store, config: (key) => config[key], log: undefined }).map((d) => [d.name, d]));
}

function mountRoutes(store, paths, config) {
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => (routes.set(path, fetch), () => routes.delete(path)) } }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths, config, log: undefined, updates: undefined, version: '8.6.235' });
  return async (path, query = '') => {
    const handler = routes.get(path);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}?${query}`));
    return { status: response.status, body: await response.json() };
  };
}

test('r290: loci_recall returns future-valid live entries (query and empty-query paths) and still skips expired ones', async (t) => {
  const { store, home, scopes } = openTestStore(t);
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active' };
  const now = Date.now();
  const future = store.write({ ...base, title: 'alpha future valid entry', body: 'alpha entry body future wording', evidence: { quote: 'probe' }, validTo: now + 3_600_000 }).entry;
  const expired = store.write({ ...base, title: 'alpha expired entry', body: 'alpha entry body expired wording', evidence: { quote: 'probe' }, validTo: now - 3_600_000 }).entry;
  const open = store.write({ ...base, title: 'alpha open entry', body: 'alpha entry body open wording', evidence: { quote: 'probe' } }).entry;
  const keys = [base.scopeKey];

  const listed = store.list({ scopeKeys: keys, live: true, limit: 50 });
  assert.deepEqual(listed.items.map((item) => item.id).sort(), [future.id, open.id].sort(), 'list live: future + open only');
  assert.equal(store.stats({ scopeKeys: keys }).live, 2);
  assert.deepEqual(store.indexEntries({ scopeKeys: keys }).map((item) => item.id).sort(), [future.id, open.id].sort());

  const searched = await search(store, { query: 'alpha entry body', scopeKeys: keys, limit: 50, detail: 'snippet' });
  assert.equal(searched.total, 2, 'search sees the future-valid entry');
  assert.equal(searched.hits.some((hit) => hit.id === future.id), true);
  assert.equal(searched.hits.some((hit) => hit.id === expired.id), false);

  const tools = toolsFor(store);
  const exec = execFor(home);
  const recall = await tools.loci_recall.execute({ query: 'alpha entry body', limit: 10 }, exec);
  assert.equal(recall.total, 2);
  assert.equal(recall.returned, 2, 'no match is silently dropped from the recall groups');
  assert.equal(recall.withheld, 0);
  assert.deepEqual(recall.groups.episode.map((entry) => entry.id).sort(), [future.id, open.id].sort());
  assert.equal(recall.groups.episode.some((entry) => entry.id === expired.id), false);

  const emptyRecall = await tools.loci_recall.execute({ query: '', limit: 10 }, exec);
  assert.equal(emptyRecall.total, 2);
  assert.equal(emptyRecall.returned, 2, 'the empty-query listing path also keeps the future-valid entry');
  assert.deepEqual(emptyRecall.groups.episode.map((entry) => entry.id).sort(), [future.id, open.id].sort());
});

test('r290: search, recall, doctor and index-section rendering default to the Store clock (controlled clock)', async (t) => {
  const T = Date.now() - 30 * 86_400_000;
  const { store, home, paths, scopes } = openTestStore(t, {}, { now: () => T });
  const base = { ...workspaceFields(scopes), class: 'episode', trustSource: 'user', status: 'active' };
  // A is live at the store clock T (validTo T+1h) but already expired at the real wall clock.
  const A = store.write({ ...base, title: 'clock probe expiring soon', body: 'clock probe alpha body', evidence: { quote: 'probe' }, validTo: T + 3_600_000 }).entry;
  const B = store.write({ ...base, title: 'clock probe long valid', body: 'clock probe beta body', evidence: { quote: 'probe' }, validTo: T + 60 * 86_400_000 }).entry;
  const C = store.write({ ...base, title: 'clock probe no end', body: 'clock probe gamma body', evidence: { quote: 'probe' } }).entry;
  const expired = store.write({ ...base, title: 'clock probe expired', body: 'clock probe delta body', evidence: { quote: 'probe' }, validTo: T - 3_600_000 }).entry;
  const keys = [base.scopeKey];
  const expected = [A.id, B.id, C.id].sort();

  assert.deepEqual(store.list({ scopeKeys: keys, live: true, limit: 50 }).items.map((item) => item.id).sort(), expected);
  assert.equal(store.stats({ scopeKeys: keys }).live, 3);
  assert.deepEqual(store.indexEntries({ scopeKeys: keys }).map((item) => item.id).sort(), expected);

  const searched = await search(store, { query: 'clock probe', scopeKeys: keys, limit: 50, detail: 'snippet' });
  assert.equal(searched.total, 3, 'search defaults to store.now(), not Date.now()');
  assert.deepEqual(searched.hits.map((hit) => hit.id).sort(), expected);
  const emptySearch = await search(store, { query: '', scopeKeys: keys, limit: 50, detail: 'snippet' });
  assert.equal(emptySearch.total, 3, 'the recent-list branch defaults to store.now() too');
  assert.equal(emptySearch.hits.some((hit) => hit.id === expired.id), false);

  const tools = toolsFor(store);
  const exec = execFor(home);
  const recall = await tools.loci_recall.execute({ query: 'clock probe', limit: 10 }, exec);
  assert.equal(recall.total, 3);
  assert.equal(recall.returned, 3);
  assert.deepEqual(recall.groups.episode.map((entry) => entry.id).sort(), expected);
  const emptyRecall = await tools.loci_recall.execute({ query: '', limit: 10 }, exec);
  assert.equal(emptyRecall.returned, 3);
  assert.equal(emptyRecall.groups.episode.some((entry) => entry.id === expired.id), false);

  const config = effectiveConfig({});
  const report = runDoctor({ store, paths, config: (key) => config[key], engines: undefined, hostVersion: undefined, pluginVersion: '1.0.0' });
  const injection = report.checks.find((check) => check.name === 'injection');
  assert.ok(injection, 'doctor must carry the injection row');
  assert.match(injection.detail, /3 active entries available to loci_recall/, 'doctor recallable count uses the Store clock');

  const rendered = renderIndexBody({ store, scopeKeys: keys, scopeLabel: 'clock probe', config: (key) => config[key] });
  assert.equal(rendered.listed, 3);
  assert.equal(rendered.total, 3);
  assert.ok(rendered.text.includes('clock probe expiring soon'), 'the rendered index section keeps the entry live at the Store clock');
  assert.equal(rendered.text.includes('clock probe expired'), false);

  const get = mountRoutes(store, paths, config);
  const preview = await get('/api/loci/preview');
  assert.equal(preview.status, 200);
  assert.equal(preview.body.total, 3);
  assert.equal(preview.body.listed, 3);
  assert.ok(String(preview.body.text).includes('clock probe expiring soon'), 'GET /api/loci/preview reads the Store clock');

  // The real injected prompt section path (createIndexSection) uses the same clock for its cache key and rendering.
  const indexConfig = effectiveConfig({ recallMode: 'index' });
  const section = createIndexSection({
    store,
    config: (key) => indexConfig[key],
    resolveContext: () => ({ scopeKeys: keys, scopeLabel: 'clock probe', sessionId: undefined, scopeKey: keys[0], cwd: home }),
    log: undefined,
  });
  const text = section.text({});
  assert.ok(text.includes('clock probe expiring soon'), 'the per-turn index section reads the Store clock');
  assert.equal(text.includes('clock probe expired'), false);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { budgetFor, utf8Bytes } from '../../src/host/budget.js';
import { createTools } from '../../src/host/tools/tools.js';
import { DEFAULTS } from '../../src/host/config.js';

/**
 * Round 127 (8.6.84) — one source for byte-budget parameters: `store.budgetParameters()`.
 *
 * The panel card / CLI `show` / `store.muPositions()` already evaluated the budget from the store's own parameters
 * (live overrides first, then config). `GET /api/loci/item` and the host tools rebuilt a second parameter object from
 * the config copy they were handed, so when the store's live parameters differed from that copy the detail view and
 * the tools disagreed with the card. Now `/item` takes `p` + `budget` straight from the same muPositions() row (falling
 * back to `budgetFor(..., store.budgetParameters())` for a head that is not on the axis, e.g. soft-deleted), and the
 * tools' budgetParameters() delegates to the store. This test pins the divergence case: a store whose live budget
 * parameters are 3000 B / hardRatio 2.5 while the config object handed to the route and the tools still says the
 * defaults (anchor 1850 B, hard ratio 4/3 ≈ 1.3333, hard 2467).
 */
const overrides = { budgetAnchorBytes: 3000, budgetHardRatio: 2.5 };

function mount(store, config) {
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: {}, config, log: undefined, updates: undefined, version: '8.6.84' });
  return async (id) => {
    const handler = routes.get('/api/loci/item');
    assert.ok(handler, '/api/loci/item must be mounted');
    const response = await handler(new Request(`http://local/api/loci/item?id=${encodeURIComponent(id)}`));
    return { status: response.status, body: await response.json() };
  };
}

test('budget parameters have one source: /api/loci/item and the tools follow store.budgetParameters() (live overrides), not the config copy they were handed', async (t) => {
  const p = openTestStore(t, {}, { live: (key) => overrides[key] });
  const store = p.store;
  // Fixture sanity: the config copy says the defaults, the store's live parameters say 3000 / 2.5.
  assert.equal(p.effective.budgetAnchorBytes, DEFAULTS.budgetAnchorBytes, 'config copy carries the default anchor');
  assert.equal(p.effective.budgetHardRatio, DEFAULTS.budgetHardRatio, 'config copy carries the default hard ratio');
  assert.notEqual(DEFAULTS.budgetAnchorBytes, 3000);
  const params = store.budgetParameters();
  assert.equal(params.anchorBytes, 3000);
  assert.equal(params.hardRatio, 2.5);

  const f = { ...workspaceFields(p.scopes), trustSource: 'tool', evidence: { quote: 'observed in r127 test' } };
  const episode = store.write({ ...f, class: 'episode', title: 'r127 budget episode', body: 'Budget single source fixture episode about rollout notes.', status: 'active' }).entry;
  const boundary = store.write({ ...f, class: 'boundary', title: 'r127 budget boundary', body: 'Never deploy on fridays without a rollback plan.', whenCondition: 'never deploy on fridays', strength: 'hard', evidence: { quote: 'observed in r127 test' }, status: 'active' }).entry;
  const procedure = store.write({ ...f, class: 'procedure', title: 'r127 budget procedure', body: 'Staging rollout procedure with a short check.', goal: 'r127 goal', whenCondition: 'staging', outcomeKey: 'service healthy', steps: ['run it'], verifyCmd: 'node --version', status: 'active' }).entry;
  const archived = store.write({ ...f, class: 'episode', title: 'r127 budget archived', body: 'Archived fixture kept on the axis.', status: 'active' }).entry;
  store.archive(archived.id, true, { actor: 'panel', reason: 'r127 fixture' });
  const deleted = store.write({ ...f, class: 'episode', title: 'r127 budget deleted', body: 'Soft-deleted fixture is off the axis.', status: 'active' }).entry;
  store.forget(deleted.id, { mode: 'soft', reason: 'r127 fixture' });

  const positions = new Map(store.muPositions().entries.map((row) => [row.id, row]));
  const getItem = mount(store, p.effective);

  // --- /api/loci/item returns exactly the muPositions() p + budget for every head that is on the axis (incl. archived) ---
  for (const entry of [episode, boundary, procedure, archived]) {
    const position = positions.get(entry.id);
    assert.ok(position, `${entry.class} ${entry.title} is on the axis`);
    const got = await getItem(entry.id);
    assert.equal(got.status, 200, `item ${entry.id} status`);
    assert.equal(got.body.entry.p, position.p, `${entry.title}: p matches muPositions`);
    assert.deepEqual(got.body.entry.budget, position.budget, `${entry.title}: budget matches muPositions byte for byte`);
    assert.deepEqual(got.body.entry.budget, budgetFor({ bytes: utf8Bytes(entry.body), p: position.p, class: entry.class }, params), `${entry.title}: same values as budgetFor(store.budgetParameters())`);
    assert.equal(got.body.entry.budget.bytes, utf8Bytes(entry.body));
    assert.ok(got.body.entry.budget.suggested > 2500, `${entry.title}: live anchor 3000 is used, not the stale 1850 (got ${got.body.entry.budget.suggested})`);
    assert.ok(got.body.entry.budget.suggested <= 3000 && got.body.entry.budget.hard <= Math.round(3000 * 2.5), 'within the live curve');
    assert.ok(got.body.entry.budget.hard >= Math.round(got.body.entry.budget.suggested * 2.49), 'live hardRatio 2.5 applied, not the stale default 4/3');
  }

  // --- soft-deleted head is off the axis: p null and a fallback budget from the SAME store parameters (entrance anchor) ---
  const del = await getItem(deleted.id);
  assert.equal(del.status, 200);
  assert.equal(del.body.entry.status, 'deleted');
  assert.equal(del.body.entry.p, null);
  assert.deepEqual(del.body.entry.budget, { bytes: utf8Bytes(deleted.body), suggested: 3000, hard: 7500, floor: 400, over: 'none' });
  assert.deepEqual(del.body.entry.budget, budgetFor({ bytes: utf8Bytes(deleted.body), p: undefined, class: 'episode' }, params));

  // --- host tools: record budget and recall hit budget follow the store's live parameters too ---
  const tools = Object.fromEntries(createTools({ store, config: (k) => p.effective[k], log: undefined, hostVersion: 'x' }).map((tool) => [tool.name, tool]));
  const context = fakeExec('session-test', p.home);
  const body = 'Budget probe body about rollout cache.';
  const rec = await tools.loci_record.execute({ class: 'episode', title: 'r127 budget probe', body, situation: 'probe', attempt: 'a', outcome: 'o', next: 'n', evidence: 'probe evidence' }, context);
  assert.deepEqual(rec.budget, { bytes: utf8Bytes(body), suggested: 3000, hard: 7500, floor: 400, over: 'none' }, 'loci_record budget uses store.budgetParameters()');
  assert.equal(rec.budget.hard, Math.round(rec.budget.suggested * 2.5));
  assert.equal(rec.budget.suggested, params.anchorBytes, 'new entry sits at the live entrance anchor');
  const recalled = await tools.loci_recall.execute({ query: 'budget probe', limit: 5 }, context);
  const candidates = Object.values(recalled.groups ?? {}).flat();
  const hit = candidates.find((entry) => entry.id === rec.entry.id);
  assert.ok(hit, 'the freshly recorded episode is recalled');
  const hitPos = store.muPositions().entries.find((row) => row.id === rec.entry.id);
  assert.ok(hitPos);
  assert.equal(hit.p, hitPos.p, 'recall hit p matches muPositions');
  assert.deepEqual({ suggested: hit.suggested, hard: hit.hard, floor: hit.floor, over: hit.over }, { suggested: hitPos.budget.suggested, hard: hitPos.budget.hard, floor: hitPos.budget.floor, over: hitPos.budget.over }, 'recall hit budget matches muPositions');
  assert.ok(hit.suggested > 2500 && hit.hard >= Math.round(hit.suggested * 2.49), 'recall hit uses the live 3000 / 2.5 curve, not the stale config copy');
});

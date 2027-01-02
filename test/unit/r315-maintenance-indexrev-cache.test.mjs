import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { createIndexSection, renderIndexBody } from '../../src/host/inject/index-section.js';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 315 (8.6.260) — the maintenance retirement sweep must move index_rev, because it changes the injected set.
 *
 * Observed on the 8.6.259 source (temporary Store probe, muRetireAfter=15, one fixed clock):
 *  - a section rendered once listed the target and was cached; its ids were then injected (mu_active = current mu);
 *  - use activity outside this section (recordInjection for other ids) advanced mu without touching index_rev;
 *  - maintenance() retired 10 rows (target valid_to = now) but index_rev stayed 61 before and after, and
 *    nextTemporalBoundary stayed null (valid_to = now is not a FUTURE boundary);
 *  - the cached section returned the exact old text still listing the target, while renderIndexBody, indexEntries
 *    and search all excluded it, and a fresh section instance excluded it.
 *
 * Fix (comment notes 8.6.260 / round 315; only src/host/store/store.js changed): bump index_rev after the sweep
 * when it closed at least one row. A sweep that closes nothing leaves index_rev (and the cache) alone.
 */
const T0 = Date.UTC(2027, 0, 2, 10, 0, 0);
const FIELDS = { class: 'episode', trustSource: 'tool', status: 'active' };
const write = (store, fields, title, body) => store.write({ ...FIELDS, ...fields, title, body, evidence: { quote: 'q' } }).entry;
function sectionFor(store, scopes, home, config) {
  return createIndexSection({
    store,
    config: (key) => config[key],
    log: undefined,
    resolveContext: () => ({
      sessionId: 'r315-cache',
      scopeKey: scopes.workspace,
      cwd: home,
      scopeKeys: [scopes.workspace],
      scopeLabel: 'workspace:r315',
      lastUserText: undefined,
    }),
  });
}

test('r315: maintenance retirement bumps index_rev and the cached prompt section drops the retired entry', async (t) => {
  const clock = T0;
  const { store, scopes, home } = openTestStore(t, { muRetireAfter: 15 }, { now: () => clock });
  const fields = workspaceFields(scopes);
  const target = write(store, fields, 'r315 retire me', 'r315 retire me unique body');
  const others = [];
  for (let i = 0; i < 59; i += 1) {
    others.push(write(store, fields, `r315 filler ${i} zz${i}`, `r315 filler body ${i} distinct ${i} q${(i * 37) % 101}`).id);
  }
  const config = { ...effectiveConfig({ home, vectorMode: 'off' }), muRetireAfter: 15, recallMode: 'index' };
  const section = sectionFor(store, scopes, home, config);
  const assembly = { agent: { session: { id: 'r315-cache', header: { cwd: home } } } };
  const beforeText = section.text(assembly);
  assert.ok(beforeText.includes('r315 retire me'), 'fixture: the first render lists the target and caches the text');
  // Use activity outside this section's listed ids advances mu without bumping index_rev and without refreshing the
  // target's use stamp: 200 calls * 50 ids -> log(1.1) each (~ +19 mu).
  for (let i = 0; i < 200; i += 1) {
    store.recordInjection({ sessionId: 'r315-other', scopeKey: 'workspace:other', bytes: 10, listed: 50, hidden: 0, ids: others.slice(0, 50), source: 'section' });
  }
  const targetRow = store.db
    .prepare('SELECT mu_processed, (SELECT mu_active FROM memory_usage u WHERE u.id = ?) AS mu_active FROM memory WHERE id = ?')
    .get(target.id, target.id);
  const cutoff = store.muNow() - 15;
  assert.ok(Math.max(Number(targetRow.mu_processed), Number(targetRow.mu_active ?? 0)) <= cutoff, 'fixture: target is stale at the cutoff');
  assert.equal(store.nextTemporalBoundary([scopes.workspace], clock), null, 'no future validity boundary exists (valid_to is written as now)');
  const revBefore = store.indexRev();
  const summary = store.maintenance();
  assert.ok(summary.closedCandidates >= 1, 'the sweep closed at least the target');
  assert.equal(store.db.prepare('SELECT valid_to FROM memory WHERE id = ?').get(target.id).valid_to, clock, 'target retired with valid_to = now');
  assert.equal(store.indexRev(), revBefore + 1, 'closing rows bumps index_rev by one');
  const direct = renderIndexBody({ store, scopeKeys: [scopes.workspace], scopeLabel: 'workspace:r315', config: (key) => config[key], now: clock });
  assert.equal(direct.text.includes('r315 retire me'), false, 'direct render excludes the retired target');
  const afterText = section.text(assembly);
  assert.equal(afterText.includes('r315 retire me'), false, 'the cached section must not keep the retired target');
  assert.notEqual(afterText, beforeText);
  assert.equal(store.indexEntries({ scopeKeys: [scopes.workspace], now: clock, limit: 500 }).some((row) => row.id === target.id), false);
  const found = await search(store, { query: 'r315 retire me', scopeKeys: [scopes.workspace], statuses: ['active'], limit: 10, detail: 'snippet', now: clock });
  assert.equal(found.hits.length, 0, 'search excludes the retired target too');
});

test('r315: a lossless sweep (nothing to retire) leaves index_rev and the cached section alone', (t) => {
  const clock = T0;
  const { store, scopes, home } = openTestStore(t, { muRetireAfter: 15 }, { now: () => clock });
  const fields = workspaceFields(scopes);
  write(store, fields, 'r315 fresh entry', 'r315 fresh entry body');
  const config = { ...effectiveConfig({ home, vectorMode: 'off' }), muRetireAfter: 15, recallMode: 'index' };
  const section = sectionFor(store, scopes, home, config);
  const assembly = { agent: { session: { id: 'r315-cache', header: { cwd: home } } } };
  const beforeText = section.text(assembly);
  assert.ok(beforeText.includes('r315 fresh entry'));
  const rev = store.indexRev();
  const summary = store.maintenance();
  assert.equal(summary.closedCandidates, 0);
  assert.equal(store.indexRev(), rev, 'no row changed, so no index revision bump');
  assert.equal(section.text(assembly), beforeText, 'the cached section is still reused');
  // Default threshold 0 disables retirement entirely.
  const second = openTestStore(t, {}, { now: () => clock });
  write(second.store, workspaceFields(second.scopes), 'r315 default threshold', 'r315 default threshold body');
  const revDefault = second.store.indexRev();
  assert.equal(second.store.maintenance().closedCandidates, 0);
  assert.equal(second.store.indexRev(), revDefault);
});

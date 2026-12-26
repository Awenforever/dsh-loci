import assert from 'node:assert/strict';
import { test } from 'node:test';
import { numericInput } from '../../src/host/numeric.js';
import { cfg } from '../../src/host/config.js';
import { budgetFor } from '../../src/host/budget.js';
import { muDelta } from '../../src/host/store/mu.js';
import { search } from '../../src/host/store/search.js';
import { buildActivity } from '../../src/host/store/activity.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 186 (8.6.136) — one shared numeric-input rule (src/host/numeric.js).
 *
 * Before this round the same expression — "a number as received, or Number(non-blank string), anything else NaN" —
 * was copied into cfg() (config.js), budget numeric() and the inline bytes check (budget.js), mu numeric() (mu.js),
 * search()'s page-size normalisation (search.js) and buildActivity()'s `since` (activity.js); each of the 8.6.131–
 * 8.6.135 fixes had to find and patch every copy. numericInput() now owns only that rule; each surface keeps its own
 * gate (cfg: non-finite → field default; budget/mu: non-finite → null; search: NaN → 10, Infinity → 50, floor/clamp;
 * activity: non-finite → 0). probe-numeric-r186.mjs on the 8.6.135 source vs the working tree: 162 behaviour rows
 * (117 cfg/budget/mu rows + 25 search limits + 20 activity sincings + default) identical after normalising the moving
 * "future" timestamp (normalizedIdentical true, differing lines 0).
 */
test('numericInput: numbers pass through as received, non-blank numeric strings are read with Number(), everything else is NaN', () => {
  for (const n of [0, -0, 5, -3, 1.5, 1e9, Infinity, -Infinity]) {
    const r = numericInput(n);
    assert.equal(typeof r, 'number');
    assert.ok(Object.is(r, n), `${String(n)} passes through (Object.is)`);
  }
  assert.ok(Number.isNaN(numericInput(NaN)), 'NaN number passes through as NaN');
  const strings = [['5', 5], [' 5 ', 5], ['1e3', 1000], ['0x10', 16], ['-3', -3], ['0', 0], ['1.5', 1.5], ['Infinity', Infinity], ['-Infinity', -Infinity]];
  for (const [raw, expected] of strings) {
    assert.ok(Object.is(numericInput(raw), expected), `string ${JSON.stringify(raw)} -> ${String(expected)}`);
  }
  for (const raw of ['', '   ', '\t', '\n', ' \t ', 'abc', 'NaN', '5px', '1,5', '--1']) {
    assert.ok(Number.isNaN(numericInput(raw)), `string ${JSON.stringify(raw)} is not numeric`);
  }
  for (const raw of [true, false, null, undefined, [], [5], [2, 3], {}, { valueOf: () => 7 }, () => 1, 5n]) {
    assert.ok(Number.isNaN(numericInput(raw)), `${Object.prototype.toString.call(raw)} ${String(typeof raw === 'object' ? '' : raw)} is not numeric`);
  }
});

test('each surface keeps its own gate on top of the shared rule: cfg default, budget/mu null, search 10/50, activity 0', async (t) => {
  // cfg(): finite number or non-blank numeric string is used as is (0 and negatives included — no range policy here);
  // anything non-finite returns the field default (sectionMaxBytes default 3584).
  assert.equal(cfg({ sectionMaxBytes: 1024 }, 'sectionMaxBytes'), 1024);
  assert.equal(cfg({ sectionMaxBytes: ' 1024 ' }, 'sectionMaxBytes'), 1024);
  assert.equal(cfg({ sectionMaxBytes: '1e3' }, 'sectionMaxBytes'), 1000);
  assert.equal(cfg({ sectionMaxBytes: 0 }, 'sectionMaxBytes'), 0);
  for (const bad of [true, false, '', '   ', [], [1024], {}, NaN, Infinity, -Infinity, 'Infinity', 'abc']) {
    assert.equal(cfg({ sectionMaxBytes: bad }, 'sectionMaxBytes'), 3584, `cfg falls back to the default for ${String(bad)}`);
  }
  // budget: bytes true / [] / {} / Infinity → null; numbers and numeric strings pass; negative stays a number here.
  for (const bad of [true, false, '', '   ', [], [12], {}, NaN, Infinity, -Infinity, 'Infinity', 'abc']) {
    const r = budgetFor({ bytes: bad, p: 10, class: 'episode' }, {});
    assert.equal(r.bytes, null, `budgetFor bytes ${String(bad)} -> null`);
    assert.equal(r.over, 'none');
  }
  assert.equal(budgetFor({ bytes: 12, p: 10, class: 'episode' }, {}).bytes, 12);
  assert.equal(budgetFor({ bytes: '12', p: 10, class: 'episode' }, {}).bytes, 12);
  assert.equal(budgetFor({ bytes: ' 12 ', p: 10, class: 'episode' }, {}).bytes, 12);
  // mu: wAdd true / [] / '' / negative / Infinity → default weight 1 (ln 2); numeric string '2' → 2 (ln 3); 0 → off.
  assert.ok(Math.abs(muDelta(1, 0, true) - Math.log(2)) < 1e-12);
  assert.ok(Math.abs(muDelta(1, 0, '2') - Math.log(3)) < 1e-12);
  assert.ok(Math.abs(muDelta(1, 0, 0) - 0) < 1e-12);
  assert.ok(Math.abs(muDelta(1, 0, Infinity) - Math.log(2)) < 1e-12);
  assert.ok(Math.abs(muDelta(1, 0, -1) - Math.log(2)) < 1e-12);
  assert.ok(Math.abs(muDelta(1, 0, [2]) - Math.log(2)) < 1e-12);
  // search(): NaN / non-numeric shapes → default 10; numeric strings, Infinity and fractions keep the 8.6.115/8.6.134
  // documented clamp; empty-query listRecent path uses the same variable.
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  for (let i = 1; i <= 15; i += 1) h.store.write({ ...fields, class: 'episode', title: `r186 note ${i}`, body: `r186marker note ${i}.`, evidence: { quote: `r186 p${i}` } });
  const base = { query: 'r186marker', scopeKeys: [h.scopes.workspace], statuses: ['active'] };
  for (const bad of [true, false, '', '   ', [], [5], {}, NaN, 'abc']) {
    const r = await search(h.store, { ...base, limit: bad });
    assert.equal(r.limit, 10, `search limit ${String(bad)} -> default 10`);
    assert.equal(r.returned, 10);
  }
  assert.equal((await search(h.store, { ...base, limit: '3' })).limit, 3);
  assert.equal((await search(h.store, { ...base, limit: Infinity })).limit, 50);
  assert.equal((await search(h.store, { ...base, limit: 2.9 })).limit, 2);
  assert.equal((await search(h.store, { ...base, limit: 0 })).limit, 1);
  // activity: numeric-string since now filters like the number (8.6.135); non-numeric / non-finite since means no lower bound.
  const all = buildActivity(h.store, { limit: 50 });
  assert.ok(all.items.length >= 3);
  const future = Date.now() + 60_000;
  assert.equal(buildActivity(h.store, { limit: 50, since: future }).items.length, 0);
  assert.equal(buildActivity(h.store, { limit: 50, since: String(future) }).items.length, 0);
  for (const bad of [true, false, '', '   ', [], [future], {}, NaN, Infinity, 'abc']) {
    assert.equal(buildActivity(h.store, { limit: 50, since: bad }).items.length, all.items.length, `activity since ${String(bad)} means no lower bound`);
  }
});

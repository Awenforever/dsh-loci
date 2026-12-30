import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * Round 246 (8.6.194) — a filter value that is supplied but is not an array closes uniformly.
 *
 * Observed on the 8.6.193 source: 8.6.193 made a non-array `statuses`/`tags` close, but `within`, `classes` and `kinds`
 * still treated any non-array value as if the filter had never been supplied. `within: 'session:x'` silently became
 * the whole-tree default, and `classes: 'episode'` / `kinds: 'boundary'` silently matched every class — the same
 * "supplied filter that names nothing widens" shape the previous rounds closed elsewhere. `excluding` is a subtraction
 * and cannot widen, so a non-array `excluding` stays the same no-op as an unusable `excluding` list (8.6.191).
 *
 * Omitted / null `within` stays the whole-tree default, empty `within: []` / `classes: []` / `kinds: []` keep their
 * documented no-filter behaviour, and usable entries in a mixed array still work (8.6.191 / 8.6.192).
 */

function record(playground, sessionId, fields) {
  const defs = createTools({ store: playground.store, config: (key) => DEFAULTS[key], log: undefined });
  return defs
    .find((definition) => definition.name === 'loci_record')
    .execute(
      { evidence: 'tool/call 1', ...fields },
      { agent: { session: { id: sessionId, header: { cwd: playground.home, agentPreset: 'ptc' } } }, signal: { aborted: false } },
    );
}

async function seeded(t) {
  const { store, scopes, home } = openTestStore(t);
  const playground = { store, home };
  const a = await record(playground, 'session-r246-a', { class: 'episode', title: 'r246 marker alpha', body: 'alpha body', situation: 's', attempt: 'a', outcome: 'o', next: 'n' });
  const b = await record(playground, 'session-r246-b', { class: 'episode', title: 'r246 marker beta', body: 'beta body', situation: 's', attempt: 'a', outcome: 'o', next: 'n' });
  const c = await record(playground, 'session-r246-c', { class: 'boundary', title: 'r246 marker rule', body: 'rule body', constraint: 'r246 must hold' });
  return { store, scopes, a, b, c };
}

const base = { query: 'r246 marker', limit: 10, detail: 'snippet' };

test('a supplied non-array within closes both branches; omitted/null/empty within stay whole-tree', async (t) => {
  const { store, scopes, a } = await seeded(t);
  const open = await search(store, { ...base, scopeKeys: [scopes.workspace], within: [a.entry.nodeId] });
  assert.equal(open.total, 1, 'a usable within narrows to its node');

  for (const value of ['session:r246', 5, {}, false]) {
    const query = await search(store, { ...base, scopeKeys: [scopes.workspace], within: value });
    assert.equal(query.total, 0, `within ${JSON.stringify(value)} must not widen a query to the whole tree`);
    assert.equal(query.hits.length, 0);
    const recent = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], within: value });
    assert.equal(recent.total, 0, `within ${JSON.stringify(value)} must close the listing too`);
    assert.equal(recent.hits.length, 0);
  }

  for (const value of [undefined, null, []]) {
    const query = await search(store, { ...base, scopeKeys: [scopes.workspace], ...(value === undefined ? {} : { within: value }) });
    assert.equal(query.total, 3, `within ${JSON.stringify(value)} keeps the whole-tree default`);
  }
});

test('a supplied non-array classes/kinds closes both branches; null/empty stay no-filter', async (t) => {
  const { store, scopes } = await seeded(t);
  for (const key of ['classes', 'kinds']) {
    for (const value of ['episode', 5, {}, false]) {
      const query = await search(store, { ...base, scopeKeys: [scopes.workspace], [key]: value });
      assert.equal(query.total, 0, `${key}: ${JSON.stringify(value)} must not widen to every class`);
      assert.equal(query.hits.length, 0);
      const recent = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], [key]: value });
      assert.equal(recent.total, 0, `${key}: ${JSON.stringify(value)} must close the listing too`);
      assert.equal(recent.hits.length, 0);
    }
    for (const value of [null, []]) {
      const query = await search(store, { ...base, scopeKeys: [scopes.workspace], [key]: value });
      assert.equal(query.total, 3, `${key}: ${JSON.stringify(value)} stays no class filter`);
    }
  }
});

test('a supplied non-array excluding stays a subtraction no-op and never widens or excludes', async (t) => {
  const { store, scopes } = await seeded(t);
  for (const value of ['session:r246', 5, {}, false, null, []]) {
    const query = await search(store, { ...base, scopeKeys: [scopes.workspace], excluding: value });
    assert.equal(query.total, 3, `excluding ${JSON.stringify(value)} removes nothing`);
    const recent = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], excluding: value });
    assert.equal(recent.total, 3, `excluding ${JSON.stringify(value)} on the listing removes nothing`);
  }
});

test('cursor validation survives closed non-array within/classes on both branches', async (t) => {
  const { store, scopes } = await seeded(t);
  const openPage = await search(store, { ...base, scopeKeys: [scopes.workspace], limit: 1 });
  assert.ok(openPage.cursor);
  for (const [key, value] of [['within', 'session:r246'], ['classes', 'episode']]) {
    const invalid = await search(store, { ...base, scopeKeys: [scopes.workspace], [key]: value, cursor: 'zzz' });
    assert.equal(invalid.error, 'cursor-invalid', `${key}: undecodable cursor refused first`);
    const mismatch = await search(store, { ...base, scopeKeys: [scopes.workspace], [key]: value, cursor: openPage.cursor });
    assert.equal(mismatch.error, 'cursor-mismatch', `${key}: an open cursor cannot page a closed result set`);
  }

  const openList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], limit: 1 });
  assert.ok(openList.cursor);
  for (const [key, value] of [['within', 'session:r246'], ['classes', 'episode']]) {
    const invalidList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], [key]: value, cursor: 'zzz' });
    assert.equal(invalidList.error, 'cursor-invalid');
    const mismatchList = await search(store, { ...base, query: '', scopeKeys: [scopes.workspace], [key]: value, cursor: openList.cursor });
    assert.equal(mismatchList.error, 'cursor-mismatch');
  }
});

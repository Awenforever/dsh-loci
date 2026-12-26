import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * Round 164 (8.6.115) — search page-size and MCP cursor input validation.
 *
 * `search()` used to compute `Math.max(1, Math.min(scoped.limit ?? 10, 50))` without checking finiteness: a NaN
 * limit (e.g. MCP `limit: "abc"` or `{}` through Number(...)) reached SQLite as NaN and returned
 * `total=60 returned=0 limit=NaN hasMore=true` — an empty page claiming more hits — and a fractional limit 2.5 was
 * passed through as-is (`limit: 2.5 returned: 2`).
 *
 * MCP `loci_search` now validates the two paginating inputs before search(): per its inputSchema, `limit` must be a
 * JSON integer 1..50 (absent / null still means default 10; strings, fractions, booleans, arrays, objects and
 * out-of-range numbers are tool errors — previously "5" worked by Number coercion, 0/51 silently clamped, 2.5 went
 * fractional); `cursor` when present (and not null) must be a string — a non-string cursor used to be ignored so the
 * caller silently received page 1 again; it is now the same invalid-cursor tool error as an undecodable token.
 * Both are thrown Errors -> JSON-RPC { content: [text], isError: true }, never a rendered page.
 *
 * Defensively, `search()` itself now normalises the limit: NaN / non-numeric -> default 10; finite values floored
 * then clamped to 1..50; Infinity -> 50; negative -> 1. Valid pages are unchanged.
 * 8.6.134 update: this round's test records that `true`, `[]` and `[5]` used to coerce (to 1, 1 and 5) "as before";
 * they are no longer page sizes — a boolean, array, object, blank string or non-numeric string now gives the default
 * 10 (same rule as cfg() 8.6.131, budget 8.6.132 and the mu clock 8.6.133). The numeric expectations below are
 * untouched (0 / negative -> 1, fractions floored, Infinity / 100 -> 50, '3' -> 3).
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const INVALID = 'invalid cursor (pass the cursor value printed by a previous search)';
const BAD_LIMIT = 'limit must be a whole number from 1 to 50';
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);
const nextCursor = (text) => { const m = text.match(/^next cursor: (\S+)$/m); return m ? m[1] : undefined; };

function setup(t, count = 5) {
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const ids = [];
  for (let i = 1; i <= count; i += 1) {
    ids.push(h.store.write({ ...fields, class: 'episode', title: `r164 note ${i}`, body: `r164marker note ${i}.`, evidence: { quote: `r164 p${i}` } }).entry.id);
  }
  h.store.write({ ...fields, class: 'episode', title: 'other r164 note', body: 'another r164othermarker note.', evidence: { quote: 'r164 other' } });
  h.store.close();
  return { ...h, ids };
}
function mcpRun(home, calls, withList = false) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r164-test', version: '0' } } };
  const list = withList ? [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }] : [];
  const input = [hello, ...list, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_search', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}

test('MCP loci_search limit is validated per its schema: integers 1..50 work (absent/null = default 10), every malformed or out-of-range limit is a tool error "limit must be a whole number from 1 to 50" instead of an empty NaN page or silent clamp; schema/description document it', (t) => {
  const h = setup(t, 5);
  const invalid = ['abc', '5', '', 0, -1, 51, 100, 2.5, 0.1, true, false, {}, [], [2]];
  const calls = [
    [3, { query: 'r164marker', limit: 2 }],
    [4, { query: 'r164marker' }],
    [5, { query: 'r164marker', limit: null }],
    [6, { query: 'r164marker', limit: 50 }],
    [7, { query: 'r164marker', limit: 1 }],
    ...invalid.map((limit, i) => [100 + i, { query: 'r164marker', limit }]),
  ];
  const res = mcpRun(h.home, calls, true);
  const tool = res.msgs.find((m) => m.id === 2).result.tools.find((x) => x.name === 'loci_search');
  assert.equal(tool.inputSchema.properties.limit.type, 'integer');
  assert.equal(tool.inputSchema.properties.limit.minimum, 1);
  assert.equal(tool.inputSchema.properties.limit.maximum, 50);
  assert.ok(tool.inputSchema.properties.limit.description.includes('whole number from 1 to 50'), 'limit property says whole number 1..50');
  assert.ok(tool.inputSchema.properties.limit.description.includes('tool error'), 'limit property says malformed values are tool errors');
  assert.ok(tool.description.includes('limit must be a whole number from 1 to 50'), 'tool description states the limit rule');
  assert.ok(tool.description.includes('non-string cursor'), 'tool description names non-string cursors as invalid');
  // valid pages unchanged
  const t3 = res.textOf(3);
  assert.equal(res.isError(3), false, t3);
  assert.ok(t3.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'), t3.split('\n')[0]);
  assert.equal(hitIds(t3).length, 2);
  const cur = nextCursor(t3);
  assert.ok(typeof cur === 'string' && cur.length > 10);
  for (const id of [4, 5]) {
    const tx = res.textOf(id);
    assert.equal(res.isError(id), false, tx);
    assert.ok(tx.split('\n')[0].startsWith('total=5 returned=5 hasMore=false'), `id ${id}: ${tx.split('\n')[0]}`);
    assert.equal(nextCursor(tx), undefined);
  }
  const t6 = res.textOf(6);
  assert.equal(res.isError(6), false, t6);
  assert.ok(t6.split('\n')[0].startsWith('total=5 returned=5 hasMore=false'), t6.split('\n')[0]);
  const t7 = res.textOf(7);
  assert.equal(res.isError(7), false, t7);
  assert.ok(t7.split('\n')[0].startsWith('total=5 returned=1 hasMore=true'), t7.split('\n')[0]);
  assert.ok(typeof nextCursor(t7) === 'string');
  // every malformed / out-of-range limit is a tool error with the exact sentence and no rendered page
  for (let i = 0; i < invalid.length; i += 1) {
    const id = 100 + i;
    assert.equal(res.isError(id), true, `limit ${JSON.stringify(invalid[i])} must be isError true`);
    assert.equal(res.textOf(id), BAD_LIMIT, `limit ${JSON.stringify(invalid[i])}`);
    assert.equal(res.textOf(id).includes('total='), false);
    assert.equal(res.textOf(id).includes('hasMore='), false);
  }
  // the server keeps answering good calls after all refusals (page 2 still works with the earlier cursor)
  const after = mcpRun(h.home, [[300, { query: 'r164marker', limit: 2, cursor: cur }]]);
  const t300 = after.textOf(300);
  assert.equal(after.isError(300), false, t300);
  assert.ok(t300.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'), t300.split('\n')[0]);
  assert.equal(hitIds(t300).length, 2);
  assert.equal(new Set([...hitIds(t3), ...hitIds(t300)]).size, 4);
});

test('MCP loci_search refuses a non-string cursor as the invalid-cursor tool error for any query (including empty-plan x and !!!) instead of silently ignoring it and returning page 1; null still means no cursor and a valid string token still continues the walk', (t) => {
  const h = setup(t, 5);
  const page1 = mcpRun(h.home, [[3, { query: 'r164marker', limit: 2 }]]);
  const cur = nextCursor(page1.textOf(3));
  assert.ok(typeof cur === 'string' && cur.length > 10);
  const badCursors = [0, 1, -5, true, false, {}, [], { token: cur }, ['x'], { toString: 'x' }];
  const calls = badCursors.map((cursor, i) => [100 + i, { query: 'r164marker', limit: 2, cursor }]);
  calls.push([200, { query: 'x', cursor: 123 }], [201, { query: '!!!', cursor: {} }], [202, { query: 'r164marker', cursor: '' }], [203, { query: 'r164marker', cursor: 'not-a-token' }], [204, { query: 'r164marker', cursor: '12345' }]);
  calls.push([205, { query: 'r164marker', limit: 2, cursor: null }]);
  calls.push([206, { query: 'r164marker', limit: 2, cursor: cur }]);
  const res = mcpRun(h.home, calls);
  for (let i = 0; i < badCursors.length; i += 1) {
    const id = 100 + i;
    assert.equal(res.isError(id), true, `cursor ${JSON.stringify(badCursors[i])} must be isError true`);
    assert.equal(res.textOf(id), INVALID, `cursor ${JSON.stringify(badCursors[i])}`);
    assert.equal(/^(total=|m_)/m.test(res.textOf(id)), false, 'never a rendered page');
  }
  for (const id of [200, 201, 202, 203, 204]) {
    assert.equal(res.isError(id), true, `id ${id}`);
    assert.equal(res.textOf(id), INVALID, `id ${id}`);
    assert.equal(res.textOf(id).includes('total='), false);
  }
  // null cursor behaves as absent: first page again (default limit 10 -> all 5)
  const t205 = res.textOf(205);
  assert.equal(res.isError(205), false, t205);
  assert.ok(t205.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'), t205.split('\n')[0]);
  assert.deepEqual(hitIds(t205), hitIds(page1.textOf(3)), 'null cursor returns the same first page as page 1');
  // a real string token still continues the walk after every refusal
  const t206 = res.textOf(206);
  assert.equal(res.isError(206), false, t206);
  assert.ok(t206.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'), t206.split('\n')[0]);
  assert.equal(hitIds(t206).length, 2);
  assert.equal(new Set([...hitIds(page1.textOf(3)), ...hitIds(t206)]).size, 4, 'valid continuation returns new hits, not page 1 again');
});

test('search() normalises the page size defensively: NaN / non-numeric limit -> default 10 (not an empty NaN page), fractional limits are floored, out-of-range clamps to 1..50, Infinity -> 50, numeric strings still work; valid pages and cursor paging with a normalised limit stay consistent', async (t) => {
  // This test calls search() in-process, so the store must stay open (setup() closes it for the MCP subprocess tests).
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  for (let i = 1; i <= 15; i += 1) h.store.write({ ...fields, class: 'episode', title: `r164 note ${i}`, body: `r164marker note ${i}.`, evidence: { quote: `r164 p${i}` } });
  const base = { query: 'r164marker', scopeKeys: [h.scopes.workspace], statuses: ['active'] };
  const run = (limit) => search(h.store, { ...base, limit });
  for (const bad of [NaN, 'abc', {}]) {
    const r = await run(bad);
    assert.equal(r.error, undefined);
    assert.equal(r.limit, 10, `limit ${String(bad)} reports default 10`);
    assert.equal(r.total, 15);
    assert.equal(r.returned, 10, `limit ${String(bad)} returns 10 hits, not 0`);
    assert.equal(r.hits.length, 10);
    assert.equal(r.hasMore, true);
  }
  // 8.6.134: booleans and arrays are not page sizes. Before this they coerced (true -> 1, [] -> 0 -> 1, [5] -> 5)
  // "as before"; now they take the same default as any malformed limit, 10.
  const plainTrue = await run(true);
  assert.equal(plainTrue.limit, 10, 'a boolean is not a page size (8.6.134: default 10, used to coerce to 1)');
  assert.equal(plainTrue.returned, 10);
  const plainFalse = await run(false);
  assert.equal(plainFalse.limit, 10, 'false is not a page size either (used to coerce to 0 -> 1)');
  assert.equal(plainFalse.returned, 10);
  const emptyArray = await run([]);
  assert.equal(emptyArray.limit, 10, 'an array is not a page size (8.6.134: default 10, used to coerce to 0 -> 1)');
  assert.equal(emptyArray.returned, 10);
  const oneArray = await run([5]);
  assert.equal(oneArray.limit, 10, 'a one-element array is not a page size (8.6.134: default 10, used to coerce to 5)');
  assert.equal(oneArray.returned, 10);
  const undef = await run(undefined);
  assert.equal(undef.limit, 10);
  assert.equal(undef.returned, 10);
  const frac = await run(2.5);
  assert.equal(frac.limit, 2, 'fractional limit is floored');
  assert.equal(frac.returned, 2);
  assert.equal(frac.hits.length, 2);
  assert.equal(frac.hasMore, true);
  const frac2 = await run(2.9);
  assert.equal(frac2.limit, 2);
  assert.equal(frac2.returned, 2);
  for (const [input, expected] of [[0, 1], [-3, 1], [Infinity, 50], [100, 50], ['3', 3], [50, 50], [7, 7]]) {
    const r = await run(input);
    assert.equal(r.limit, expected, `limit ${String(input)} -> ${expected}`);
    assert.equal(r.returned, Math.min(expected, 15));
    assert.equal(r.hits.length, Math.min(expected, 15));
  }
  assert.equal((await run(50)).hasMore, false);
  // NaN on the empty-plan shortcut returns a normal default-limit empty page, not limit NaN
  const empty = await search(h.store, { query: '!!!', scopeKeys: [h.scopes.workspace], statuses: ['active'], limit: NaN });
  assert.equal(empty.total, 0);
  assert.equal(empty.limit, 10);
  assert.equal(empty.error, undefined);
  // cursor paging with a normalised fractional limit still walks without duplicates
  const p1 = await run(2.5);
  assert.ok(typeof p1.cursor === 'string' && p1.cursor.length > 10);
  const p2 = await search(h.store, { ...base, limit: 2.5, cursor: p1.cursor });
  assert.equal(p2.error, undefined);
  assert.equal(p2.limit, 2);
  assert.equal(p2.returned, 2);
  assert.equal(p2.hits.length, 2);
  assert.equal(new Set([...p1.hits, ...p2.hits].map((x) => x.id)).size, 4, 'two pages of two distinct hits');
  assert.equal(p2.hasMore, true);
});

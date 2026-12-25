import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 158 (8.6.111) — MCP `loci_search` surfaces a rejected cursor as a tool error (isError true) instead of
 * rendering it as an empty page. Since 8.6.110 `search()` reports `cursor-invalid` for an undecodable token on any
 * query (including the empty-plan shortcut queries like `x` or `!!!`) and `cursor-mismatch` for a decodable cursor
 * that belongs to another query / read set / filter set; `renderSearch` however printed
 * `total=0 returned=0 hasMore=false` for both, so an MCP caller could not tell "the cursor was rejected" from "there
 * are no more hits". The wording is the CLI's refusal without its `search: ` prefix:
 *   invalid cursor (pass the cursor value printed by a previous search)
 *   cursor does not match this query or its filters (run the search again to get a fresh cursor)
 * The tool description and the `cursor` property documentation now name the `next cursor:` line, the binding rule
 * (limit may change) and the error behaviour. Nothing about a successful page changed.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const INVALID = 'invalid cursor (pass the cursor value printed by a previous search)';
const MISMATCH = 'cursor does not match this query or its filters (run the search again to get a fresh cursor)';
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);
const nextCursor = (text) => { const m = text.match(/^next cursor: (\S+)$/m); return m ? m[1] : undefined; };

function setup(t) {
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const ids = [];
  for (let i = 1; i <= 5; i += 1) {
    ids.push(h.store.write({ ...fields, class: 'episode', title: `rollout note ${i}`, body: `rollout r158cursor note ${i}.`, tags: i % 2 === 0 ? ['even'] : ['odd'], evidence: { quote: `r158 p${i}` } }).entry.id);
  }
  h.store.write({ ...fields, class: 'episode', title: 'other note', body: 'another r158othermarker note.', evidence: { quote: 'r158 other' } });
  h.store.close();
  return { ...h, ids };
}
function mcpRun(home, calls, withList = false) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r158-test', version: '0' } } };
  const list = withList ? [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }] : [];
  const input = [hello, ...list, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_search', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}

test('MCP loci_search still paginates: "next cursor:" is printed while hasMore, the token continues the same query, and --limit may change between pages; schema/description document the cursor and its error behaviour', (t) => {
  const h = setup(t);
  const first = mcpRun(h.home, [
    [3, { query: 'r158cursor', limit: 2 }],
    [4, { query: 'r158cursor', limit: 3, cursor: 'PLACEHOLDER' }],
  ], true);
  const tool = first.msgs.find((m) => m.id === 2).result.tools.find((x) => x.name === 'loci_search');
  assert.equal(tool.inputSchema.properties.cursor.type, 'string');
  assert.ok(tool.inputSchema.properties.cursor.description.includes('next cursor:'), 'cursor property names the printed next-cursor line');
  assert.ok(tool.inputSchema.properties.cursor.description.includes('limit may change'), 'cursor property says --limit may change');
  assert.ok(tool.inputSchema.properties.cursor.description.includes('tool error'), 'cursor property says a rejected cursor is a tool error');
  assert.ok(tool.description.includes('next cursor: <token>'), 'tool description names the next-cursor line');
  assert.ok(tool.description.includes('tool error (isError true)'), 'tool description says a rejected cursor is a tool error, never an empty page');
  assert.deepEqual(tool.inputSchema.required, ['query']);
  assert.equal(tool.inputSchema.properties.limit.maximum, 50);
  assert.equal(tool.inputSchema.properties.tags.type, 'array');
  // page 1
  const t3 = first.textOf(3);
  assert.equal(first.isError(3), false, t3);
  assert.ok(t3.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'), t3.split('\n')[0]);
  const cur1 = nextCursor(t3);
  assert.ok(typeof cur1 === 'string' && cur1.length > 10, 'next cursor present:\n' + t3);
  assert.equal(hitIds(t3).length, 2);
  // page 2 with a different limit: the same token still walks the same result set
  const second = mcpRun(h.home, [[5, { query: 'r158cursor', limit: 3, cursor: cur1 }]]);
  const t5 = second.textOf(5);
  assert.equal(second.isError(5), false, t5);
  assert.ok(t5.split('\n')[0].startsWith('total=5 returned=3 hasMore=false'), t5.split('\n')[0]);
  assert.equal(nextCursor(t5), undefined, 'no next-cursor line on the last page');
  assert.equal(hitIds(t5).length, 3);
  const ids1 = hitIds(t3);
  const ids2 = hitIds(t5);
  assert.equal(new Set([...ids1, ...ids2]).size, 5, 'both pages together cover all five matching hits exactly once');
  assert.deepEqual([...ids1, ...ids2].sort(), [...h.ids].sort());
  // a filtered search pages inside its own tag set
  const tagged1 = mcpRun(h.home, [[6, { query: 'r158cursor', tags: ['even'], limit: 1 }]]);
  const tc = nextCursor(tagged1.textOf(6));
  assert.equal(tagged1.isError(6), false);
  assert.ok(typeof tc === 'string' && tc.length > 10, 'tagged page 1 prints a next cursor');
  const tagged2 = mcpRun(h.home, [[7, { query: 'r158cursor', tags: ['even'], limit: 1, cursor: tc }]]);
  assert.equal(tagged2.isError(7), false, tagged2.textOf(7));
  assert.equal(hitIds(tagged2.textOf(7)).length, 1);
  assert.equal(nextCursor(tagged2.textOf(7)), undefined, 'tagged page 2 is the last');
  assert.notEqual(hitIds(tagged2.textOf(7))[0], hitIds(tagged1.textOf(6))[0]);
});

test('MCP loci_search refuses an undecodable cursor with isError true and the invalid-cursor sentence for any query (including empty-plan queries x and !!!), never a rendered total=0 page — and the server keeps answering good calls afterwards', (t) => {
  const h = setup(t);
  const unknownVersion = Buffer.from(JSON.stringify({ v: 99, o: 0, h: 'deadbeef' }), 'utf8').toString('base64url');
  const calls = [];
  let id = 3;
  const ids = [];
  for (const q of ['r158cursor', 'x', '!!!']) {
    for (const cursor of ['garbage', '', 'not-a-token', unknownVersion]) {
      calls.push([id, { query: q, cursor }]);
      ids.push([id, q, cursor]);
      id += 1;
    }
  }
  const goodId = id;
  calls.push([goodId, { query: 'r158cursor', limit: 2 }]);
  const res = mcpRun(h.home, calls);
  for (const [cid, q, cursor] of ids) {
    const text = res.textOf(cid);
    const label = `query=${JSON.stringify(q)} cursor=${JSON.stringify(cursor.slice(0, 14))}`;
    assert.equal(res.isError(cid), true, `${label} → isError true; got ${JSON.stringify(text.slice(0, 80))}`);
    assert.equal(text, INVALID, `${label} → exact invalid-cursor sentence`);
    assert.equal(text.includes('total='), false, `${label} → not rendered as a result header`);
    assert.equal(text.includes('hasMore='), false, `${label} → not rendered as a page`);
    assert.equal(text.includes('returned='), false);
  }
  const tg = res.textOf(goodId);
  assert.equal(res.isError(goodId), false, tg);
  assert.ok(tg.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'));
  assert.equal(typeof nextCursor(tg), 'string');
});

test('MCP loci_search refuses a valid cursor reused with another query, read set, class, tags or asOf — and with an empty-plan query — as a mismatch tool error (isError true, exact sentence, never total=0); the matching continuation still works', (t) => {
  const h = setup(t);
  const p1 = mcpRun(h.home, [[3, { query: 'r158cursor', limit: 2 }]]);
  const cur = nextCursor(p1.textOf(3));
  assert.ok(typeof cur === 'string' && cur.length > 10);
  const mismatchCalls = [
    [10, { query: 'r158othermarker', cursor: cur }],
    [11, { query: 'r158cursor', class: 'boundary', cursor: cur }],
    [12, { query: 'r158cursor', tags: ['even'], cursor: cur }],
    [13, { query: 'r158cursor', scope: 'global', cursor: cur }],
    [14, { query: 'r158cursor', asOf: '2026-12-24T12:00:00Z', cursor: cur }],
    [15, { query: 'x', cursor: cur }],
    [16, { query: '!!!', cursor: cur }],
  ];
  const goodId = 18;
  mismatchCalls.push([goodId, { query: 'r158cursor', limit: 2, cursor: cur }]);
  // `limit` and `detail` are not part of the cursor binding (only the result set is): a caller may ask for a
  // different page size or a fuller rendering of the same continued search — covered by the good call above.
  const res = mcpRun(h.home, mismatchCalls);
  for (const [cid, args] of mismatchCalls) {
    if (cid === goodId) continue;
    const text = res.textOf(cid);
    const label = JSON.stringify(args).slice(0, 70);
    assert.equal(res.isError(cid), true, `${label} → isError true; got ${JSON.stringify(text.slice(0, 80))}`);
    assert.equal(text, MISMATCH, `${label} → exact mismatch sentence`);
    assert.equal(text.includes('total='), false, `${label} → not rendered as a result header`);
    assert.equal(text.includes('hasMore='), false, `${label} → not rendered as a page`);
  }
  const tg = res.textOf(goodId);
  assert.equal(res.isError(goodId), false, tg);
  assert.ok(tg.split('\n')[0].startsWith('total=5 returned=2 hasMore=true'), tg.split('\n')[0]);
  assert.equal(hitIds(tg).length, 2);
  assert.equal(new Set([...hitIds(p1.textOf(3)), ...hitIds(tg)]).size, 4, 'page 2 via MCP still returns the next two hits');
});

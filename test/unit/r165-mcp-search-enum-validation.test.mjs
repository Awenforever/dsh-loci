import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 165 (8.6.116) — MCP `loci_search` validates the remaining schema-shaped inputs: `class`, `detail`, `scope`,
 * `tags` and `query` itself. Before this an invalid class was dropped (asking for class "boundaries" silently returned
 * every class), an invalid detail fell back to snippet, an invalid scope silently widened to the default read set, a
 * non-array tags string silently meant "no tag filter", and a non-string query was coerced with String(...). Each is
 * now a tool error (isError true, exact sentence, never a rendered page), thrown before search():
 *   query must be a string / query is required
 *   class must be one of episode, boundary, procedure
 *   detail must be one of snippet, overview, full
 *   scope must be one of session, workspace, project, global
 *   tags must be an array of strings
 * Absent / null still means "not given" (same as before). A tags ARRAY keeps its documented element leniency: non-strings
 * and blanks are ignored, strings trimmed, duplicates removed (r141 #9 relies on this). limit/cursor strictness from
 * 8.6.115 is unchanged. Tool description names the rules; inputSchema property objects are unchanged (r141 deepEquals tags).
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);
const nextCursor = (text) => { const m = text.match(/^next cursor: (\S+)$/m); return m ? m[1] : undefined; };

function setup(t) {
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const ids = [];
  for (let i = 1; i <= 4; i += 1) {
    ids.push(h.store.write({ ...fields, class: 'episode', title: `r165 note ${i}`, body: `r165marker note ${i}.`, tags: i % 2 === 0 ? ['even'] : ['odd'], evidence: { quote: `r165 p${i}` } }).entry.id);
  }
  const boundary = h.store.write({ ...fields, class: 'boundary', title: 'r165 boundary', body: 'r165marker boundary constraint.', constraint: 'must not write production without approval', strength: 'hard', tags: ['even'], evidence: { quote: 'r165 boundary' } }).entry.id;
  h.store.write({ ...fields, class: 'episode', title: 'other r165 note', body: 'another r165othermarker note.', evidence: { quote: 'r165 other' } });
  h.store.close();
  return { ...h, ids, boundary };
}
function mcpRun(home, calls) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r165-test', version: '0' } } };
  const input = [hello, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_search', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}
const M_CLASS = 'class must be one of episode, boundary, procedure';
const M_DETAIL = 'detail must be one of snippet, overview, full';
const M_SCOPE = 'scope must be one of session, workspace, project, global';
const M_TAGS = 'tags must be an array of strings';
const M_QUERY_TYPE = 'query must be a string';
const M_QUERY_REQ = 'query is required';

test('MCP loci_search refuses invalid class / detail / scope / tags / query with exact tool-error sentences for any query instead of silently dropping the filter, and the valid enum values and tags array leniency still work', (t) => {
  const h = setup(t);
  const calls = [
    // valid enum / switch values and null = not given
    [3, { query: 'r165marker', class: 'boundary' }],
    [4, { query: 'r165marker', class: 'episode' }],
    [5, { query: 'r165marker', class: null }],
    [6, { query: 'r165marker', detail: 'overview' }],
    [7, { query: 'r165marker', detail: 'full' }],
    [8, { query: 'r165marker', detail: 'snippet' }],
    [9, { query: 'r165marker', detail: null }],
    [10, { query: 'r165marker', scope: 'workspace' }],
    [11, { query: 'r165marker', scope: 'session' }],
    [12, { query: 'r165marker', scope: null }],
    [13, { query: 'r165marker', tags: ['even'] }],
    [14, { query: 'r165marker', tags: null }],
    [15, { query: 'r165marker', tags: [] }],
    [16, { query: 'r165marker', tags: [' even ', 'even', '', 5, '   '] }],
    [17, { query: 'r165marker', tags: [123, '', '  '] }],
    [18, { query: 'r165marker', class: 'episode', tags: ['even'], detail: 'overview', scope: 'workspace', limit: 1 }],
    // invalid class (7 shapes)
    ...['boundaries', '', 'Episode', 5, true, {}, []].map((v, i) => [100 + i, { query: 'r165marker', class: v }]),
    // invalid detail (7 shapes)
    ...['short', '', 'FULL', 5, true, {}, []].map((v, i) => [110 + i, { query: 'r165marker', detail: v }]),
    // invalid scope (7 shapes)
    ...['workspce', '', 'Workspace', 5, true, {}, []].map((v, i) => [120 + i, { query: 'r165marker', scope: v }]),
    // invalid tags type (5 shapes; arrays keep element leniency above)
    ...['even', 5, true, {}, { even: true }].map((v, i) => [130 + i, { query: 'r165marker', tags: v }]),
    // invalid query type (4 shapes) and missing/blank query (4 shapes)
    ...[123, true, {}, []].map((v, i) => [140 + i, { query: v }]),
    [150, {}], [151, { query: null }], [152, { query: '' }], [153, { query: '   ' }],
    // invalid values on empty-plan queries still surface the argument error first (not a silent empty page)
    [160, { query: 'x', class: 'boundaries' }],
    [161, { query: '!!!', scope: 'workspce' }],
    [162, { query: 'x', tags: 'even' }],
  ];
  const res = mcpRun(h.home, calls);
  const tool = res.msgs.find((m) => m.id === 2).result.tools.find((x) => x.name === 'loci_search');
  assert.ok(tool.description.includes('class, detail and scope must be one of their schema values'), 'tool description states the enum rule');
  assert.ok(tool.description.includes('tags must be an array'), 'tool description states the tags array rule');
  assert.ok(tool.description.includes('non-string / blank tag entries are ignored and trimmed'), 'tool description keeps the tags element leniency');
  // schema property objects unchanged
  assert.deepEqual(tool.inputSchema.properties.tags, { type: 'array', items: { type: 'string' }, description: 'Only entries carrying every named tag (all must be present).' });
  assert.deepEqual(tool.inputSchema.properties.class.enum, ['episode', 'boundary', 'procedure']);
  assert.deepEqual(tool.inputSchema.properties.detail.enum, ['snippet', 'overview', 'full']);
  assert.deepEqual(tool.inputSchema.properties.scope.enum, ['session', 'workspace', 'project', 'global']);
  assert.deepEqual(tool.inputSchema.required, ['query']);
  // valid calls
  const expectHeader = (id, prefix) => {
    const tx = res.textOf(id);
    assert.equal(res.isError(id), false, `id ${id}: ${tx.slice(0, 120)}`);
    assert.ok(tx.split('\n')[0].startsWith(prefix), `id ${id}: ${tx.split('\n')[0]}`);
    return tx;
  };
  assert.equal(hitIds(expectHeader(3, 'total=1 returned=1 hasMore=false')).length, 1, 'class boundary -> only the boundary');
  assert.equal(hitIds(expectHeader(4, 'total=4 returned=4 hasMore=false')).length, 4, 'class episode -> four episodes');
  assert.equal(hitIds(expectHeader(5, 'total=5 returned=5 hasMore=false')).length, 5, 'class null -> no class filter');
  for (const id of [6, 7, 8, 9]) assert.equal(hitIds(expectHeader(id, 'total=5 returned=5 hasMore=false')).length, 5);
  assert.equal(hitIds(expectHeader(10, 'total=5 returned=5 hasMore=false')).length, 5, 'scope workspace -> all five');
  for (const id of [11, 12]) expectHeader(id, 'total='); // scope session may be empty, just must not be an error
  assert.equal(hitIds(expectHeader(13, 'total=3 returned=3 hasMore=false')).length, 3, 'tags even -> two even episodes + boundary');
  assert.equal(hitIds(expectHeader(14, 'total=5 returned=5 hasMore=false')).length, 5, 'tags null -> no tag filter');
  assert.equal(hitIds(expectHeader(15, 'total=5 returned=5 hasMore=false')).length, 5, 'tags [] -> no tag filter');
  assert.equal(hitIds(expectHeader(16, 'total=3 returned=3 hasMore=false')).length, 3, 'messy tags array still trims/dedupes/ignores blanks and non-strings');
  assert.equal(hitIds(expectHeader(17, 'total=5 returned=5 hasMore=false')).length, 5, 'an array of only non-strings/blanks -> no tag filter, not an error');
  const t18 = expectHeader(18, 'total=2 returned=1 hasMore=true');
  assert.equal(hitIds(t18).length, 1);
  const cur = nextCursor(t18);
  assert.ok(typeof cur === 'string' && cur.length > 10, 'combined filters page 1 prints next cursor');
  // invalid enum values
  for (let i = 0; i < 7; i += 1) {
    const id = 100 + i;
    assert.equal(res.isError(id), true, `class case ${i}`);
    assert.equal(res.textOf(id), M_CLASS, `class case ${i}`);
  }
  for (let i = 0; i < 7; i += 1) {
    const id = 110 + i;
    assert.equal(res.isError(id), true, `detail case ${i}`);
    assert.equal(res.textOf(id), M_DETAIL, `detail case ${i}`);
  }
  for (let i = 0; i < 7; i += 1) {
    const id = 120 + i;
    assert.equal(res.isError(id), true, `scope case ${i}`);
    assert.equal(res.textOf(id), M_SCOPE, `scope case ${i}`);
  }
  for (let i = 0; i < 5; i += 1) {
    const id = 130 + i;
    assert.equal(res.isError(id), true, `tags case ${i}`);
    assert.equal(res.textOf(id), M_TAGS, `tags case ${i}`);
  }
  for (let i = 0; i < 4; i += 1) {
    const id = 140 + i;
    assert.equal(res.isError(id), true, `query type case ${i}`);
    assert.equal(res.textOf(id), M_QUERY_TYPE, `query type case ${i}`);
  }
  for (const id of [150, 151, 152, 153]) {
    assert.equal(res.isError(id), true, `query missing case ${id}`);
    assert.equal(res.textOf(id), M_QUERY_REQ, `query missing case ${id}`);
  }
  assert.equal(res.isError(160), true); assert.equal(res.textOf(160), M_CLASS);
  assert.equal(res.isError(161), true); assert.equal(res.textOf(161), M_SCOPE);
  assert.equal(res.isError(162), true); assert.equal(res.textOf(162), M_TAGS);
  for (const id of [100, 109, 116, 119, 126, 129, 134, 139, 143, 153, 160, 161, 162]) {
    assert.equal(/total=/.test(res.textOf(id)), false, `refusal ${id} is never a rendered page`);
  }
  // page 2 with the same filters and the earlier cursor still continues (validators do not disturb paging)
  const second = mcpRun(h.home, [[200, { query: 'r165marker', class: 'episode', tags: ['even'], detail: 'overview', scope: 'workspace', limit: 1, cursor: cur }]]);
  const t200 = second.textOf(200);
  assert.equal(second.isError(200), false, t200);
  assert.ok(t200.split('\n')[0].startsWith('total=2 returned=1 hasMore=false'), t200.split('\n')[0]);
  assert.equal(hitIds(t200).length, 1);
  assert.equal(new Set([...hitIds(t18), ...hitIds(t200)]).size, 2, 'two different even episodes across the two pages');
});

test('valid filters on an empty-plan query return the normal empty page (not an error), and scope session/project/global nulls behave as before', (t) => {
  const h = setup(t);
  const res = mcpRun(h.home, [
    [3, { query: '!!!', class: 'boundary', detail: 'overview', scope: 'workspace', tags: ['even'] }],
    [4, { query: 'x', class: 'episode', tags: ['even'], detail: 'full' }],
    [5, { query: 'r165marker', scope: 'project' }],
    [6, { query: 'r165marker', scope: 'global' }],
  ]);
  const t3 = res.textOf(3);
  assert.equal(res.isError(3), false, t3);
  assert.ok(t3.split('\n')[0].startsWith('total=0 returned=0 hasMore=false'), t3.split('\n')[0]);
  assert.equal(t3.trim(), 'total=0 returned=0 hasMore=false', 'empty-plan query with valid filters renders the normal header-only empty page (MCP never prints "no match")');
  const t4 = res.textOf(4);
  assert.equal(res.isError(4), false, t4);
  assert.ok(t4.split('\n')[0].startsWith('total=0 returned=0 hasMore=false'), t4.split('\n')[0]);
  for (const id of [5, 6]) {
    const tx = res.textOf(id);
    assert.equal(res.isError(id), false, `id ${id}: ${tx.slice(0, 100)}`);
    assert.ok(tx.split('\n')[0].startsWith('total='), `id ${id} is a rendered page, not an argument error`);
  }
});

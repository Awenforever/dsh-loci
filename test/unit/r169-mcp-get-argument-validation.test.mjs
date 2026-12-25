import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 169 (8.6.120) — MCP `loci_get` validates id and the revision type before any lookup.
 *
 * Observed on the released 8.6.119 build (probe-mcpget-r169.mjs on a throwaway fixture home):
 *   - missing id -> isError true "memory not found: "; id: {} -> "memory not found: [object Object]";
 *     id: 123 -> "memory not found: 123"; id: true -> "memory not found: true" (String(args?.id ?? '') coercion);
 *   - revision: true -> Number(true) = 1 -> SUCCEEDED and returned revision 1 of the entry;
 *   - revision: [] -> Number([]) = 0 -> "revision must be >= 1"; revision: 'abc' / {} -> "revision must be an integer".
 * Now: missing / null / empty / whitespace-only id -> "id is required"; any other non-string id -> "id must be a string";
 * revision accepts a finite number or a non-blank numeric string (documented lenience kept, so `revision: '1'` still
 * reaches the both-named error with asOf), and booleans / arrays / objects / blank strings -> "revision must be an
 * integer". All are isError true; valid reads are unchanged.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const M_ID_REQ = 'id is required';
const M_ID_STR = 'id must be a string';
const M_REV_INT = 'revision must be an integer';
function mcpRun(home, calls) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r169-test', version: '0' } } };
  const input = [hello, { jsonrpc: '2.0', id: 99, method: 'tools/list' }, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_get', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}

test('MCP loci_get refuses missing / blank / non-string id and non-numeric revision shapes with exact tool errors before lookup; numeric-string revision and valid reads still work', (t) => {
  const h = openTestStore(t);
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const entry = h.store.write({ ...fields, class: 'episode', title: 'r169 note', body: 'r169 marker body', situation: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: { quote: 'r169 q' } }).entry;
  h.store.close();
  const calls = [
    // id: missing / null / empty / whitespace -> id is required
    [2, {}], [3, { id: null }], [4, { id: '' }], [5, { id: '   ' }],
    // id: wrong type -> id must be a string (previously coerced with String(...) into a misleading memory-not-found)
    [6, { id: 123 }], [7, { id: true }], [8, { id: false }], [9, { id: {} }], [10, { id: [] }], [11, { id: ['m_x'] }],
    // revision: wrong shapes -> revision must be an integer (true previously became revision 1 and returned the entry)
    [12, { id: entry.id, revision: true }], [13, { id: entry.id, revision: false }], [14, { id: entry.id, revision: [] }],
    [15, { id: entry.id, revision: {} }], [16, { id: entry.id, revision: 'abc' }], [17, { id: entry.id, revision: '' }], [18, { id: entry.id, revision: '   ' }],
    // revision: numeric rules kept
    [19, { id: entry.id, revision: 0 }], [20, { id: entry.id, revision: -1 }], [21, { id: entry.id, revision: 1.5 }],
    // valid reads
    [30, { id: entry.id }], [31, { id: entry.id, revision: 1 }], [32, { id: entry.id, revision: '1' }], [33, { id: entry.id, revision: null }],
    // unknown but syntactically valid id still gets the store's memory-not-found sentence
    [34, { id: 'm_DOES_NOT_EXIST' }],
  ];
  const res = mcpRun(h.home, calls);
  const tool = res.msgs.find((m) => m.id === 99).result.tools.find((x) => x.name === 'loci_get');
  assert.ok(tool.description.includes('id must be a non-empty string'), 'description states the id rule');
  assert.ok(tool.description.includes('revision must be an integer'), 'description states the revision rule');
  assert.deepEqual(tool.inputSchema.required, ['id']);
  assert.equal(tool.inputSchema.properties.id.type, 'string');
  assert.equal(tool.inputSchema.properties.revision.type, 'integer');
  for (const id of [2, 3, 4, 5]) { assert.equal(res.isError(id), true, `id required case ${id}`); assert.equal(res.textOf(id), M_ID_REQ, `id required case ${id}`); }
  for (const id of [6, 7, 8, 9, 10, 11]) { assert.equal(res.isError(id), true, `id type case ${id}`); assert.equal(res.textOf(id), M_ID_STR, `id type case ${id}`); }
  for (const id of [12, 13, 14, 15, 16, 17, 18]) { assert.equal(res.isError(id), true, `revision type case ${id}`); assert.equal(res.textOf(id), M_REV_INT, `revision type case ${id}`); }
  for (const id of [19, 20]) { assert.equal(res.isError(id), true, `revision range case ${id}`); assert.equal(res.textOf(id), 'revision must be >= 1', `revision range case ${id}`); }
  assert.equal(res.isError(21), true); assert.equal(res.textOf(21), M_REV_INT);
  for (const id of [2, 6, 9, 12, 16]) {
    assert.equal(res.textOf(id).includes('memory not found'), false, `refusal ${id} must not be the misleading memory-not-found sentence`);
  }
  for (const id of [30, 31, 32, 33]) {
    assert.equal(res.isError(id), false, `valid read ${id}: ${res.textOf(id).slice(0, 100)}`);
    assert.ok(res.textOf(id).includes(`${entry.id}@1 · episode · active`), `valid read ${id} returns revision 1`);
    assert.ok(res.textOf(id).includes('r169 note'));
  }
  assert.equal(res.isError(34), true);
  assert.equal(res.textOf(34), 'memory not found: m_DOES_NOT_EXIST', 'a valid-shaped unknown id still gets the store sentence');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore } from '../helpers.mjs';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 224 (8.6.175) — MCP `loci_write` gains optional boundary `exceptions`.
 *
 * Observed on the 8.6.174 source with probe-r225-mcp-write-exceptions.mjs (spawned MCP server with --allow-write in a
 * throwaway openTestStore home; canonical before/after exit 0, own stderr 0 bytes, cleanup removed, loci-test-* residual
 * 0):
 *   before: tools/list loci_write.inputSchema.properties had no `exceptions`; a boundary written with
 *     `exceptions: [' read-only dashboards ', 'staging replica', 'read-only dashboards']` returned ok but stored
 *     exceptions []; a boundary with ['bad\nline'] was accepted and stored []; episode/procedure with exceptions were
 *     accepted; all 17 calls returned "stored m_… as … · active".
 *   after: the schema declares exceptions (array of strings) and the description states the rule; the valid boundary
 *     stored ['read-only dashboards', 'staging replica'] and MCP loci_get printed
 *     `exceptions: read-only dashboards; staging replica`; [] / null / 20 items / a 300-character item are accepted;
 *     a non-array, non-string element, blank item, 301-character item, 21 items and a CR/LF item are refused (isError
 *     true, exact messages below) and nothing is written for them; episode/procedure with exceptions are refused
 *     (`exceptions can only be set on a boundary`); a boundary after refusals still stores.
 * Fix (src/mcp/server.js only): loci_write description and inputSchema gain `exceptions`; callTool validates it after
 * the class is resolved (same limits as the host tools: array of strings, trimmed non-empty 1..300 characters, at most
 * 20 items, first-seen dedupe; absent / null / [] mean no exceptions; boundary only), then passes `exceptions` into
 * fields for a boundary. The store's assertSingleLineExceptions still refuses CR/LF inside an item. Read tools, the
 * host tools, CLI, panel and storage are unchanged.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const M_STRING = 'exceptions must be an array of strings';
const M_ITEMS = 'exceptions items must be 1..300 characters';
const M_MANY = 'exceptions must have at most 20 items';
const M_LINE = 'exceptions must be single-line strings; pass one exception per array item';
const M_ONLY = 'exceptions can only be set on a boundary';
const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r225-test', version: '0' } } };
const rpcCall = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
function mcpRun(home, messages) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home, '--allow-write'], { input, encoding: 'utf8', timeout: 40_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}
function openAgain(home) {
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  return new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.175' });
}
function freshHome(t) {
  const opened = openTestStore(t);
  const home = opened.home;
  opened.store.close();
  return home;
}
const boundary = { class: 'boundary', body: 'Boundary body.', evidence: 'r225 evidence', constraint: 'always prefer local tooling' };

test('MCP loci_write boundary stores explicit exceptions (trimmed, deduped) and loci_get shows them', (t) => {
  const home = freshHome(t);
  const twenty = Array.from({ length: 20 }, (_, i) => `exception number ${i + 1}`);
  const long = 'x'.repeat(300);
  const calls = [
    [10, { ...boundary, title: 'R225 valid boundary', exceptions: [' read-only dashboards ', 'staging replica', 'read-only dashboards'] }],
    [11, { ...boundary, title: 'R225 empty exceptions', exceptions: [] }],
    [12, { ...boundary, title: 'R225 null exceptions', exceptions: null }],
    [13, { ...boundary, title: 'R225 plain boundary' }],
    [14, { ...boundary, title: 'R225 twenty exceptions', exceptions: twenty }],
    [15, { ...boundary, title: 'R225 long exception', exceptions: [long] }],
  ];
  const res = mcpRun(home, [hello, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, ...calls.map(([id, args]) => rpcCall(id, 'loci_write', args))]);
  const tool = res.msgs.find((m) => m.id === 2).result.tools.find((x) => x.name === 'loci_write');
  assert.ok(tool !== undefined, 'loci_write listed in write mode');
  assert.deepEqual(tool.inputSchema.properties.exceptions, { type: 'array', items: { type: 'string' }, description: 'boundary: explicit cases where the rule does not apply, one single-line exception per array item. Absent, null or [] means no exceptions.' });
  assert.ok(tool.description.includes('boundary needs constraint (and optionally strength and exceptions)'));
  assert.ok(tool.description.includes('exceptions must be an array of strings on a boundary only'));
  for (const old of ['scope must be workspace, project or global', 'strength must be hard, soft or advisory', 'tags and entities must be arrays', 'an invalid value is a tool error and nothing is written']) {
    assert.ok(tool.description.includes(old), 'existing description rule kept: ' + old);
  }
  for (const [id, args] of calls) {
    assert.equal(res.isError(id), false, 'write ' + id + ' ok: ' + res.textOf(id));
    const replyLines = res.textOf(id).split('\n');
    assert.match(replyLines[0], /^stored m_[A-Z0-9]+ as boundary · active \(via external-mcp\)$/);
    // 8.6.178 (round 227): a boundary that stored exceptions now confirms the stored list on a second folded line;
    // boundaries with no stored exceptions keep exactly the single stored line this test asserted before.
    assert.equal(replyLines.length, (args.exceptions ?? []).length > 0 ? 2 : 1, 'id ' + id + ': ' + res.textOf(id));
  }
  const store = openAgain(home);
  try {
    const rows = store.db.prepare('SELECT id, title FROM memory ORDER BY created_at, id').all();
    const byTitle = Object.fromEntries(rows.map((r) => [r.title, store.get(r.id).entry]));
    assert.deepEqual(byTitle['R225 valid boundary'].exceptions, ['read-only dashboards', 'staging replica'], 'trimmed and deduped, order kept');
    assert.deepEqual(byTitle['R225 empty exceptions'].exceptions, []);
    assert.deepEqual(byTitle['R225 null exceptions'].exceptions, []);
    assert.deepEqual(byTitle['R225 plain boundary'].exceptions, []);
    assert.deepEqual(byTitle['R225 twenty exceptions'].exceptions, twenty);
    assert.deepEqual(byTitle['R225 long exception'].exceptions, [long]);
    // The read facade prints them (existing behaviour, now reachable for writes made through the same facade)
    const getMsgs = mcpRun(home, [hello, rpcCall(60, 'loci_get', { id: byTitle['R225 valid boundary'].id })]);
    const getText = String(getMsgs.msgs.find((m) => m.id === 60)?.result?.content?.[0]?.text ?? '');
    assert.match(getText, /^exceptions: read-only dashboards; staging replica$/m);
    const plainText = String(mcpRun(home, [hello, rpcCall(61, 'loci_get', { id: byTitle['R225 plain boundary'].id })]).msgs.find((m) => m.id === 61)?.result?.content?.[0]?.text ?? '');
    assert.equal(plainText.includes('exceptions:'), false, 'a boundary with no exceptions prints no exceptions line');
  } finally { store.close(); }
});

test('MCP loci_write refuses invalid exceptions (isError true, exact message) and writes nothing; a boundary after refusals still stores', (t) => {
  const home = freshHome(t);
  const cases = [
    [30, { ...boundary, title: 'R225 bad string', exceptions: 'not-an-array' }, M_STRING],
    [31, { ...boundary, title: 'R225 bad number', exceptions: 5 }, M_STRING],
    [32, { ...boundary, title: 'R225 bad object', exceptions: { a: 1 } }, M_STRING],
    [33, { ...boundary, title: 'R225 bad element', exceptions: ['ok', 5] }, M_STRING],
    [34, { ...boundary, title: 'R225 bad nested array', exceptions: [['x']] }, M_STRING],
    [35, { ...boundary, title: 'R225 bad empty item', exceptions: ['   '] }, M_ITEMS],
    [36, { ...boundary, title: 'R225 bad long item', exceptions: ['x'.repeat(301)] }, M_ITEMS],
    [37, { ...boundary, title: 'R225 bad too many', exceptions: Array.from({ length: 21 }, (_, i) => 'e' + i) }, M_MANY],
    [38, { ...boundary, title: 'R225 bad multiline', exceptions: ['bad\nline'] }, M_LINE],
    [39, { ...boundary, title: 'R225 bad carriage', exceptions: ['bad\rline'] }, M_LINE],
  ];
  const valid = [40, { ...boundary, title: 'R225 valid after refusals', exceptions: ['still works'] }];
  const res = mcpRun(home, [hello, ...cases.map(([id, args]) => rpcCall(id, 'loci_write', args)), rpcCall(valid[0], 'loci_write', valid[1])]);
  for (const [id, , expected] of cases) {
    assert.equal(res.isError(id), true, 'id ' + id + ' must be isError true, got: ' + res.textOf(id));
    assert.equal(res.textOf(id), expected, 'id ' + id + ' exact message');
    assert.equal(res.textOf(id).includes('stored '), false, 'refusal ' + id + ' must not claim a stored id');
  }
  assert.equal(res.isError(valid[0]), false, res.textOf(valid[0]));
  assert.match(res.textOf(valid[0]), /^stored m_[A-Z0-9]+ as boundary · active/);
  const store = openAgain(home);
  try {
    const rows = store.db.prepare('SELECT id, title FROM memory ORDER BY created_at, id').all();
    assert.deepEqual(rows.map((r) => r.title), ['R225 valid after refusals'], 'only the valid boundary was written');
    const entry = store.get(rows[0].id).entry;
    assert.deepEqual(entry.exceptions, ['still works']);
    assert.equal(entry.revision, 1);
  } finally { store.close(); }
});

test('MCP loci_write refuses exceptions on episode and procedure (empty list included; null stays ignored) and writes nothing for them', (t) => {
  const home = freshHome(t);
  const episode = { class: 'episode', body: 'b', evidence: 'e', situation: 's', attempt: 'a', outcome: 'o', next: 'n' };
  const procedure = { class: 'procedure', body: 'b', evidence: 'e', goal: 'g', steps: ['s'], outcomeKey: 'o', verifyCmd: 'node --version' };
  const res = mcpRun(home, [hello,
    rpcCall(20, 'loci_write', { ...episode, title: 'R225 episode with exceptions', exceptions: ['x'] }),
    rpcCall(21, 'loci_write', { ...episode, class: 'procedure', title: 'R225 procedure with exceptions', goal: 'g', steps: ['s'], outcomeKey: 'o', verifyCmd: 'node --version', exceptions: ['x'] }),
    rpcCall(22, 'loci_write', { ...episode, title: 'R225 episode null exceptions', exceptions: null }),
    rpcCall(23, 'loci_write', { ...episode, title: 'R225 episode no exceptions' }),
    rpcCall(24, 'loci_write', { ...procedure, title: 'R225 procedure empty exceptions', exceptions: [] }),
  ]);
  // Any supplied exceptions value on a non-boundary class is refused (an empty array included, like the host tools);
  // null / absent stay ignored as the facade's legacy rule for schema-shaped inputs.
  for (const id of [20, 21, 24]) {
    assert.equal(res.isError(id), true, 'id ' + id + ' must be refused: ' + res.textOf(id));
    assert.equal(res.textOf(id), M_ONLY);
  }
  for (const id of [22, 23]) {
    assert.equal(res.isError(id), false, 'id ' + id + ' stays accepted: ' + res.textOf(id));
    assert.match(res.textOf(id), /^stored m_[A-Z0-9]+ as episode · active/);
  }
  const store = openAgain(home);
  try {
    const rows = store.db.prepare('SELECT id, title, class FROM memory ORDER BY created_at, id').all();
    assert.deepEqual(rows.map((r) => r.title), ['R225 episode null exceptions', 'R225 episode no exceptions']);
    for (const r of rows) assert.deepEqual(store.get(r.id).entry.exceptions, [], 'non-boundary rows carry no exceptions');
  } finally { store.close(); }
});

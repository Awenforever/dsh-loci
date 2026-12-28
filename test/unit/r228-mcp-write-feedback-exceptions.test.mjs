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
 * Round 227 (8.6.178) — MCP `loci_write` confirms the stored boundary exceptions.
 *
 * Observed on the 8.6.177 source with probe-mcp-write-feedback-r228.mjs (real MCP server subprocess over stdio in a
 * throwaway openTestStore home, --allow-write; canonical before/after exit 0, main probe stderr 0 bytes; the child
 * MCP servers' own expected facade log lines were 98/102 bytes; cleanup removed, loci-test-* residual 0):
 *   before: loci_write returned exactly `stored m_… as boundary · active (via external-mcp)` (one line) for every
 *     boundary, including one written with exceptions [' read-only dashboards ', 'staging replica\tsecond',
 *     'read-only dashboards'] (stored trimmed/deduped as ['read-only dashboards', 'staging replica\tsecond']) and an
 *     identical duplicate (` · identical entry already present`). The stored list was only visible from a separate
 *     loci_get (`exceptions: read-only dashboards; staging replica second`).
 *   after: that write reply has a second line `exceptions: read-only dashboards; staging replica second` (tabs folded,
 *     stored array still raw with the tab); the identical duplicate repeats the same second line after its stored
 *     line; a boundary with [] or no exceptions and an episode keep exactly their single stored line; a boundary with
 *     a single '  spaced   value  ' item echoes `exceptions: spaced value`.
 * Fix (src/mcp/server.js only): extract `boundaryExceptionsLabel(entry)` (the folded `exceptions: …` label already
 * printed by loci_get via `line(String(item))`, joined by '; ', or '' when empty), use it in renderClassFields and
 * append it to loci_write's stored line when the stored entry is a boundary with a non-empty exceptions array.
 * Read tools, validation, storage, the host tools and CLI are unchanged.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r228-test', version: '0' } } };
const rpcCall = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
function mcpRun(home, messages, allowWrite) {
  const input = messages.map((m) => JSON.stringify(m)).join('\n') + '\n';
  const args = allowWrite ? [SERVER, '--home', home, '--cwd', home, '--allow-write'] : [SERVER, '--home', home, '--cwd', home];
  const run = spawnSync(process.execPath, args, { input, encoding: 'utf8', timeout: 40_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}
function openAgain(home) {
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  return new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.178' });
}
function freshHome(t) {
  const opened = openTestStore(t);
  const home = opened.home;
  opened.store.close();
  return home;
}
const boundary = { class: 'boundary', body: 'Boundary body.', evidence: 'r228 evidence', constraint: 'never deploy on Fridays', strength: 'hard' };
const STORED_LINE = /^stored m_[A-Z0-9]+ as (boundary|episode|procedure) · active \(via external-mcp\)$/;

test('MCP loci_write confirms a boundary\'s stored exceptions on a second folded line (tab folded, stored array raw)', (t) => {
  const home = freshHome(t);
  const hostile = [' read-only dashboards ', 'staging replica\tsecond', 'read-only dashboards'];
  const res = mcpRun(home, [hello, rpcCall(10, 'loci_write', { ...boundary, title: 'R228 boundary with exceptions', exceptions: hostile })], true);
  assert.equal(res.isError(10), false, res.textOf(10));
  const text = res.textOf(10);
  const lines = text.split('\n');
  assert.equal(lines.length, 2, 'stored line + one folded exceptions line: ' + JSON.stringify(text));
  assert.match(lines[0], STORED_LINE);
  assert.equal(lines[1], 'exceptions: read-only dashboards; staging replica second', 'trimmed, deduped, tab folded: ' + text);
  assert.equal(text.includes('\t'), false, 'no raw tab in the reply');
  assert.equal(lines.filter((l) => l.startsWith('exceptions:')).length, 1, 'exactly one exceptions line');
  const store = openAgain(home);
  try {
    const entry = store.get(res.textOf(10).match(/^stored (m_[A-Z0-9]+) /)[1]).entry;
    assert.deepEqual(entry.exceptions, ['read-only dashboards', 'staging replica\tsecond'], 'stored array is raw: trimmed and deduped, internal tab kept');
    assert.equal(entry.class, 'boundary');
    // the read facade prints the same folded label, from the shared helper
    const get = mcpRun(home, [hello, rpcCall(20, 'loci_get', { id: entry.id })], false);
    assert.equal(get.isError(20), false, get.textOf(20));
    const getLines = get.textOf(20).split('\n');
    assert.ok(getLines.includes('exceptions: read-only dashboards; staging replica second'), 'loci_get still prints the folded label: ' + get.textOf(20));
    assert.equal(getLines.filter((l) => l.startsWith('exceptions:')).length, 1);
  } finally { store.close(); }
});

test('MCP loci_write keeps the single stored line for boundaries without exceptions, episodes and procedures', (t) => {
  const home = freshHome(t);
  const episode = { class: 'episode', title: 'R228 episode', body: 'Episode body.', evidence: 'r228 evidence', situation: 's', attempt: 'a', outcome: 'o', next: 'n' };
  const procedure = { class: 'procedure', title: 'R228 procedure', body: 'Procedure body.', evidence: 'r228 evidence', goal: 'g', steps: ['one step'], outcomeKey: 'o', verifyCmd: 'node --version' };
  const calls = [
    [30, { ...boundary, title: 'R228 boundary no exceptions' }, 'boundary'],
    [31, { ...boundary, title: 'R228 boundary empty exceptions', exceptions: [] }, 'boundary'],
    // Title renamed in 8.6.179: the old title ('…null exceptions') was itself flagged instruction-like by the store's
    // write gate, which loci_write now truthfully reports; this test is about clean boundaries keeping one stored line.
    [32, { ...boundary, title: 'R228 boundary omitted list', exceptions: null }, 'boundary'],
    [33, episode, 'episode'],
    [34, procedure, 'procedure'],
  ];
  const res = mcpRun(home, [hello, ...calls.map(([id, args]) => rpcCall(id, 'loci_write', args))], true);
  for (const [id, , cls] of calls) {
    assert.equal(res.isError(id), false, 'id ' + id + ': ' + res.textOf(id));
    const text = res.textOf(id);
    assert.equal(text.includes('\n'), false, 'single stored line, no exceptions line: ' + JSON.stringify(text));
    assert.match(text, STORED_LINE);
    assert.ok(text.includes(' as ' + cls + ' · '), 'class kept: ' + text);
    assert.equal(text.includes('exceptions'), false, 'no exceptions wording where the stored list is empty: ' + text);
  }
  const store = openAgain(home);
  try {
    for (const row of store.db.prepare('SELECT id, class FROM memory ORDER BY created_at, id').all()) {
      assert.deepEqual(store.get(row.id).entry.exceptions, [], 'stored list empty for ' + row.id + ' (' + row.class + ')');
    }
  } finally { store.close(); }
});

test('MCP loci_write\'s identical-entry reply repeats the folded exceptions, a spaced item folds on one line, and refusals never echo a list', (t) => {
  const home = freshHome(t);
  const args = { ...boundary, title: 'R228 dedupe boundary', exceptions: [' read-only probe ', 'staging replica\tsecond', 'read-only probe'] };
  const res = mcpRun(home, [hello,
    rpcCall(40, 'loci_write', args),
    rpcCall(41, 'loci_write', args),
    rpcCall(42, 'loci_write', { ...boundary, title: 'R228 spaced exception', exceptions: ['  spaced   value  '] }),
    rpcCall(43, 'loci_write', { ...boundary, title: 'R228 bad multiline', exceptions: ['bad\nline'] }),
    rpcCall(44, 'loci_write', { ...boundary, title: 'R228 bad episode', class: 'episode', exceptions: ['x'] }),
  ], true);
  const first = res.textOf(40); const second = res.textOf(41);
  const firstId = first.match(/^stored (m_[A-Z0-9]+) /)?.[1];
  assert.ok(firstId, 'first write stored: ' + first);
  assert.deepEqual(first.split('\n'), [first.split('\n')[0], 'exceptions: read-only probe; staging replica second']);
  assert.equal(second.split('\n').length, 2, 'dedupe reply stays two lines: ' + JSON.stringify(second));
  assert.equal(second.split('\n')[0], `stored ${firstId} as boundary · active (via external-mcp) · identical entry already present`);
  assert.equal(second.split('\n')[1], 'exceptions: read-only probe; staging replica second', 'dedupe reply repeats the folded stored list');
  assert.equal(second.includes('\t'), false);
  // a stored item with repeated internal spaces is trimmed on write and folded by the reply's line() helper
  assert.equal(res.isError(42), false, res.textOf(42));
  assert.deepEqual(res.textOf(42).split('\n').slice(1), ['exceptions: spaced value'], 'folded onto one line: ' + JSON.stringify(res.textOf(42)));
  // refusals keep their exact error text and never claim a stored id or echo a list
  assert.equal(res.isError(43), true);
  assert.equal(res.textOf(43), 'exceptions must be single-line strings; pass one exception per array item');
  assert.equal(res.textOf(43).includes('stored '), false);
  assert.equal(res.textOf(43).includes('exceptions:'), false);
  assert.equal(res.isError(44), true);
  assert.equal(res.textOf(44), 'exceptions can only be set on a boundary');
  assert.equal(res.textOf(44).includes('stored '), false);
  const store = openAgain(home);
  try {
    const rows = store.db.prepare('SELECT id, title FROM memory ORDER BY created_at, id').all();
    assert.deepEqual(rows.map((r) => r.title), ['R228 dedupe boundary', 'R228 spaced exception'], 'only the two valid new writes exist');
    assert.deepEqual(store.get(rows[0].id).entry.exceptions, ['read-only probe', 'staging replica\tsecond']);
    assert.deepEqual(store.get(rows[1].id).entry.exceptions, ['spaced   value'], 'repeated internal spaces kept in the stored item');
  } finally { store.close(); }
});

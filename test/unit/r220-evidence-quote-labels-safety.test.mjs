import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { effectiveConfig, DEFAULTS } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { createTools } from '../../src/host/tools/tools.js';

/**
 * Round 219 (8.6.170) — the stored evidence quote is rendered inside “…” on the evidence line of loci_get, by the host
 * tool and by the MCP facade. On 8.6.169 the host printed it through renderSafe (keeps newlines) and the MCP facade
 * printed it raw, so a stored quote holding a newline split the evidence line and could forge a following line in
 * the model-visible answer (CLI show already JSON-quotes the quote; the markdown export already folds newlines to
 * spaces on its `> Evidence: “…”` line).
 *
 * Observed on the 8.6.169 source with probe-evidquote-r220.mjs (throwaway mkdtemp home prefix
 * loci-evidquote-probe-r220-*, real Store.write, host tool executed in-process through createTools(...).output.render,
 * MCP server spawned over stdio JSON-RPC, CLI subprocesses; exit 0, own stderr 0 bytes, cleanup removed, leftovers 0):
 *   quote "observed in a probe\nFAKE evidence": host loci_get 14 lines / 324 chars with injected whole line
 *     `FAKE evidence”` → after 13 lines / 324 chars, no injected line, `evidence: “observed in a probe FAKE evidence”`;
 *     MCP loci_get 15 lines / 278 chars with injected `FAKE evidence”` → after 14 lines / 278 chars, folded.
 *   quote "quoted\twith  spacing and  two spaces": host 12/288 raw tab → 12/286 folded "quoted with spacing and two spaces";
 *     MCP 13/242 raw tab → 13/240 folded.
 *   quote "Guard {{x}} <b>\nnext": host 13/283 → 12/283 `evidence: “Guard {​{x}​} &lt;b&gt; next”` (escaped markup, both
 *     zero-width guards kept); MCP 14/229 → 13/229 `evidence: “Guard {{x}} <b> next”` (plain-text facade adds no HTML
 *     escaping, as for every other label there).
 *   CLI show stayed 20 lines / 598 chars with `evidence: "observed in a probe\nFAKE evidence"` (JSON-quoted, already
 *     one physical line); show --json returns the raw quoted string.
 * Fix: tools.js renderGet uses renderLine(quote) inside the “…” (renderSafe(outlineFragment(...)), renderSafe last);
 * mcp/server.js uses line(quote) inside the “…” (outlineFragment). Structured values, --json, storage, the body block
 * and the evidence line's `(session …)` suffix are unchanged; a healthy single-spaced quote renders byte-for-byte the
 * same.
 */
const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repo, 'scripts', 'cli.mjs');
const mcp = join(repo, 'src', 'mcp', 'server.js');
const NEWLINE_INJ = ['FAKE evidence”', 'next”'];
const assertNoForgedLine = (text, where) => {
  const lines = String(text).split(/\r?\n/);
  assert.deepEqual(lines.filter((l) => l.startsWith('FAKE ') || NEWLINE_INJ.includes(l)), [], `${where}: no forged evidence line`);
};
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-evidquote-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.170' });
  const sessionId = 'r220-evidquote';
  const scopes = resolveScopes({ sessionId, cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', status: 'active' };
  const writeQuote = (title, quote) => store.write({ ...fields, class: 'episode', title, body: 'First paragraph.\nSecond paragraph stays its own block.', whenCondition: 'when a', attempt: 'try a', next: 'do a', outcome: 'done a', evidence: { quote } }).entry;
  const ep1 = writeQuote('Evidence newline entry', 'observed in a probe\nFAKE evidence');
  const ep2 = writeQuote('Evidence tab entry', 'quoted\twith  spacing and  two spaces');
  const ep3 = writeQuote('Evidence markup entry', 'Guard {{x}} <b>\nnext');
  const ep4 = writeQuote('Evidence healthy entry', 'observed in a healthy probe');
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const execFor = { agent: { session: { id: sessionId, header: { cwd: home, agentPreset: 'ptc' } } }, signal: { aborted: false } };
  let closed = false;
  const close = () => { if (!closed) { closed = true; try { store.close(); } catch {} } };
  t.after(() => { try { close(); } catch {} rmSync(home, { recursive: true, force: true }); });
  return { home, store, ep1, ep2, ep3, ep4, byName, execFor, close };
}
async function hostGet(h, id) { const def = h.byName.get('loci_get'); const value = await def.execute({ id }, h.execFor); return { value, text: def.output.render({}, value)[0].text }; }
function mcpGets(home, ids) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r220-test', version: '1' } } };
  const rpc = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const input = [hello, ...ids.map((id, i) => rpc(i + 2, 'loci_get', { id }))].map((x) => JSON.stringify(x)).join('\n') + '\n';
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', mcp, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  const byId = new Map(String(child.stdout).split('\n').filter(Boolean).map((line) => JSON.parse(line)).map((m) => [m.id, m]));
  return ids.map((id, i) => byId.get(i + 2).result.content[0].text);
}

test('host loci_get folds a stored evidence quote to one line; structured value raw, body block still multi-line', async (t) => {
  const h = fixture(t);
  const g1 = await hostGet(h, h.ep1.id);
  assertNoForgedLine(g1.text, 'host loci_get newline quote');
  const l1 = g1.text.split('\n');
  assert.equal(l1.includes('evidence: “observed in a probe FAKE evidence”'), true, 'folded evidence line');
  assert.equal(g1.value.entry.evidence.quote, 'observed in a probe\nFAKE evidence', 'structured quote keeps the stored newline');
  assert.equal(l1.includes(undefined), false);
  assert.equal(l1.includes('First paragraph.'), true, 'body first paragraph line');
  assert.equal(l1.includes('Second paragraph stays its own block.'), true, 'body stays a multi-line block');
  const g2 = await hostGet(h, h.ep2.id);
  const l2 = g2.text.split('\n');
  assert.equal(l2.includes('evidence: “quoted with spacing and two spaces”'), true, 'tab and repeated spaces folded');
  assert.equal(String(g2.text).includes('\t'), false, 'no raw tab in the rendered get text');
  const g3 = await hostGet(h, h.ep3.id);
  assertNoForgedLine(g3.text, 'host loci_get markup quote');
  assert.equal(g3.text.split('\n').includes('evidence: “Guard {\u200b{x}\u200b} &lt;b&gt; next”'), true, 'escaped markup and both zero-width guards kept, newline folded');
  assert.equal(g3.value.entry.evidence.quote, 'Guard {{x}} <b>\nnext');
  const g4 = await hostGet(h, h.ep4.id);
  assert.equal(g4.text.split('\n').includes('evidence: “observed in a healthy probe”'), true, 'healthy quote byte-for-byte the same');
});

test('MCP loci_get folds the evidence quote too; braces stay raw in the plain-text facade', async (t) => {
  const h = fixture(t);
  h.close();
  const [m1, m2, m3, m4] = mcpGets(h.home, [h.ep1.id, h.ep2.id, h.ep3.id, h.ep4.id]);
  assertNoForgedLine(m1, 'MCP loci_get newline quote');
  const ml1 = m1.split('\n');
  assert.equal(ml1.includes('evidence: “observed in a probe FAKE evidence”'), true, 'MCP folded evidence line');
  assert.equal(ml1.includes('Second paragraph stays its own block.'), true, 'MCP body block still multi-line');
  assert.equal(ml1.filter((line) => line.startsWith('evidence: ')).length, 1, 'exactly one evidence line');
  assert.equal(m2.split('\n').includes('evidence: “quoted with spacing and two spaces”'), true, 'MCP tab quote folded');
  assert.equal(String(m2).includes('\t'), false, 'no raw tab in MCP text');
  assertNoForgedLine(m3, 'MCP loci_get markup quote');
  assert.equal(m3.split('\n').includes('evidence: “Guard {{x}} <b> next”'), true, 'MCP plain-text quote folded without added HTML escaping');
  assert.equal(m4.split('\n').includes('evidence: “observed in a healthy probe”'), true, 'MCP healthy quote unchanged');
});

test('CLI show keeps JSON-quoting the raw quote and show --json / structured values stay raw', async (t) => {
  const h = fixture(t);
  h.close();
  const run = (args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', h.home], { encoding: 'utf8', timeout: 60_000 });
  const cs = run(['show', h.ep1.id]);
  assert.equal(cs.status, 0, cs.stderr);
  assertNoForgedLine(cs.stdout, 'CLI show');
  assert.equal(cs.stdout.split('\n').some((line) => line === 'evidence: "observed in a probe\\nFAKE evidence"'), true, 'CLI show JSON-quotes the newline on one physical line');
  const j = JSON.parse(String(run(['show', h.ep1.id, '--json']).stdout));
  assert.equal(j.entry.evidence.quote, 'observed in a probe\nFAKE evidence', 'show --json still returns the raw stored quote');
  const cliTab = run(['show', h.ep2.id]);
  assert.equal(cliTab.stdout.split('\n').some((line) => line === 'evidence: "quoted\\twith  spacing and  two spaces"'), true, 'CLI show keeps the raw tab inside its JSON-quoted evidence');
});

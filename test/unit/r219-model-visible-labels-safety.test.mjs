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
 * Round 218 (8.6.169) — single-line labels in the text a MODEL / external agent reads (and in the operator's show):
 * host tools loci_get + loci_recall (createTools(...).output.render), the MCP facade over stdio JSON-RPC, and the
 * provenance `from:` label. Stored titles pass cleanText at write time (newlines/tabs kept); procedure/lesson fields
 * and sourceRef may carry them too; renderSafe() strips control characters but keeps newlines, so before this release
 * a newline in any of these values split its label and forged a following line in the tool result.
 *
 * Observed on the 8.6.168 source with probe-model-labels-r219.mjs (throwaway mkdtemp home, real Store.write, host
 * tools executed in-process, MCP server spawned over stdio, CLI subprocesses; probe exit 0, stderr 0 bytes, cleanup
 * removed, leftovers 0). Injected whole lines before → after:
 *   host loci_get episode   6 → 0 (FAKE title, FAKE source, FAKE attempt, FAKE next, FAKE outcome, FAKE when)
 *   host loci_get procedure 6 → 0 (FAKE title, FAKE when, FAKE goal, FAKE outcome, FAKE step, FAKE verify)
 *   host loci_get boundary  2 → 0 (FAKE title, FAKE constraint)
 *   host loci_recall       13 → 0
 *   host loci_get with sessionTitle "Session\nFAKE session" 1 → 0
 *   CLI show episode        1 → 0 (FAKE source);  CLI show sessionTitle entry 1 → 0 (FAKE session」…)
 *   MCP loci_get episode    5 → 0; MCP loci_get procedure 6 → 0; MCP loci_get boundary 2 → 0; MCP loci_search 3 → 0;
 *   MCP loci_get sessionTitle entry 1 → 0.
 * Fix: host tools.js adds renderLine = (value) => renderSafe(outlineFragment(value)) and uses it for every
 * single-line label of renderRecall/renderGet; provenance renderOrigin folds readable node labels; MCP server.js adds
 * line = outlineFragment and uses it in renderSearch / renderClassFields / the get renderer; CLI show folds `source:`
 * and each `from:` label with titleLine. Structured values (tool return values, --json, MCP JSON-RPC) stay raw; body
 * blocks stay multi-line; renderSafe still runs last in the host tool so HTML escaping and the `{{` zero-width guard
 * are preserved.
 */
const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repo, 'scripts', 'cli.mjs');
const mcp = join(repo, 'src', 'mcp', 'server.js');
const INJ = ['FAKE title', 'FAKE session', 'FAKE source', 'FAKE attempt', 'FAKE next', 'FAKE outcome', 'FAKE when', 'FAKE goal', 'FAKE outcome', 'FAKE step', 'FAKE verify', 'FAKE constraint'];
const badLine = (line) => INJ.includes(line) || line.startsWith('FAKE ');
const linesOf = (text) => String(text).split(/\r?\n/);
const assertNoInjected = (text, where) => {
  const bad = linesOf(text).filter(badLine);
  assert.deepEqual(bad, [], `${where}: no forged whole lines`);
};
function fixture(t, prefix = 'loci-modellabels-') {
  const home = mkdtempSync(join(tmpdir(), prefix));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.169' });
  const sessionId = 'r219-modellabels';
  const scopes = resolveScopes({ sessionId, cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active' };
  const write = (input) => store.write({ ...fields, ...input }).entry;
  const ep1 = write({ class: 'episode', title: 'Deploy\nFAKE title', body: 'Episode one body.', whenCondition: 'when\nFAKE when', attempt: 'try\nFAKE attempt', next: 'do\nFAKE next', outcome: 'done\nFAKE outcome', sourceRef: 'doc\nFAKE source' });
  const ep2 = write({ class: 'episode', title: 'Tabbed\ttitle and  two spaces', body: 'Episode two body.', whenCondition: 'when tab', attempt: 'try tab', next: 'do tab', outcome: 'done tab' });
  const proc = write({ class: 'procedure', title: 'Proc\nFAKE title', body: 'Procedure body.', goal: 'Deploy\nFAKE goal', outcomeKey: 'done\nFAKE outcome', whenCondition: 'staging\nFAKE when', steps: ['first\nFAKE step', 'second step'], verifyCmd: 'echo ok\nFAKE verify' });
  const rule = write({ class: 'boundary', title: 'Rule\nFAKE title', body: 'Rule body.', whenCondition: 'never deploy\nFAKE constraint', strength: 'hard', exceptions: ['read-only probe'] });
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const execFor = { agent: { session: { id: sessionId, header: { cwd: home, agentPreset: 'ptc' } } }, signal: { aborted: false } };
  const call = async (name, args) => { const def = byName.get(name); const value = await def.execute(args, execFor); return { value, text: def.output.render({}, value)[0].text }; };
  let closed = false;
  const close = () => { if (!closed) { closed = true; try { store.close(); } catch {} } };
  t.after(() => { try { close(); } catch {} rmSync(home, { recursive: true, force: true }); });
  return { home, store, write, ep1, ep2, proc, rule, byName, execFor, call, close };
}
async function titled(h) {
  const made = await h.byName.get('loci_record').execute({ class: 'episode', title: 'Session titled entry', body: 'Body for origin probe.', situation: 'trigger line for the origin probe', attempt: 'attempt line', outcome: 'outcome line', next: 'next line', sessionTitle: 'Session\nFAKE session', evidence: 'tool/call 1' }, h.execFor);
  return made.entry;
}

test('host loci_get folds every single-line label of a model-visible result; structured values stay raw', async (t) => {
  const h = fixture(t);
  const g1 = await h.call('loci_get', { id: h.ep1.id });
  assertNoInjected(g1.text, 'host loci_get episode');
  const l1 = linesOf(g1.text);
  for (const want of ['title: Deploy FAKE title', 'source: doc FAKE source', 'attempt: try FAKE attempt', 'next: do FAKE next', 'outcome: done FAKE outcome', 'when: when FAKE when']) assert.equal(l1.includes(want), true, `episode label: ${want}`);
  assert.equal(g1.value.entry.title, 'Deploy\nFAKE title', 'structured value keeps the stored title');
  assert.equal(g1.value.entry.sourceRef, 'doc\nFAKE source');
  assert.equal(g1.value.entry.attempt, 'try\nFAKE attempt');
  const g2 = await h.call('loci_get', { id: h.proc.id });
  assertNoInjected(g2.text, 'host loci_get procedure');
  const l2 = linesOf(g2.text);
  for (const want of ['title: Proc FAKE title', 'goal: Deploy FAKE goal', 'outcome: done FAKE outcome', 'when: staging FAKE when', 'step 1: first FAKE step', 'step 2: second step', 'verify (not run yet): echo ok FAKE verify']) assert.equal(l2.includes(want), true, `procedure label: ${want}`);
  assert.equal(g2.value.entry.goal, 'Deploy\nFAKE goal');
  const g3 = await h.call('loci_get', { id: h.rule.id });
  assertNoInjected(g3.text, 'host loci_get boundary');
  const l3 = linesOf(g3.text);
  assert.equal(l3.includes('title: Rule FAKE title'), true);
  assert.equal(l3.includes('when: never deploy FAKE constraint'), true);
  assert.equal(l3.includes('exceptions: read-only probe'), true);
  // tab + repeated spaces fold to single spaces on the label line (healthy single-spaced titles are unchanged).
  const g4 = await h.call('loci_get', { id: h.ep2.id });
  assert.equal(linesOf(g4.text).includes('title: Tabbed title and two spaces'), true);
  assert.equal(String(g4.text).includes('\t'), false, 'no raw tab in the rendered get text');
  // renderSafe still runs last: markup is escaped and the zero-width guard inside {{ survives the folding.
  const esc = h.write({ class: 'episode', title: 'Guard {{x}} <b>\nnext', body: 'Escape body.', whenCondition: 'when g', attempt: 'try g', next: 'do g', outcome: 'done g' });
  const g5 = await h.call('loci_get', { id: esc.id });
  assert.equal(linesOf(g5.text).includes('title: Guard {\u200b{x}\u200b} &lt;b&gt; next'), true, 'escaped + braced title folded on one line');
  assert.equal(linesOf(g5.text).some((l) => l === 'next'), false, 'the title newline did not forge a line');
});

test('host loci_recall folds titles, lesson fields, procedure/boundary labels and the from: provenance label', async (t) => {
  const h = fixture(t);
  const r = await h.call('loci_recall', { query: 'FAKE' });
  assert.equal(r.value.returned >= 3, true, 'recall returned the hostile entries');
  assertNoInjected(r.text, 'host loci_recall');
  const l = linesOf(r.text);
  for (const want of ['    Deploy FAKE title', '    goal: Deploy FAKE goal', '    outcome: done FAKE outcome', '    when: staging FAKE when', '    attempt: try FAKE attempt', '    next: do FAKE next', '    1. first FAKE step', '    verify (not run yet): echo ok FAKE verify', '    when: never deploy FAKE constraint', '    exceptions: read-only probe', '    Rule FAKE title']) assert.equal(l.includes(want), true, `recall label: ${want}`);
  const rawTitles = Object.values(r.value.groups ?? {}).flat().map((e) => e.title);
  assert.equal(rawTitles.includes('Deploy\nFAKE title'), true, 'structured recall groups keep the stored title');
  const t2 = await h.call('loci_recall', { query: 'Tabbed' });
  assert.equal(linesOf(t2.text).includes('    Tabbed title and two spaces'), true, 'tabbed title folded in recall');
  assert.equal(linesOf(t2.text).some((line) => line.includes('\t')), false, 'no raw tab in recall lines of that hit');
  const made = await titled(h);
  assert.equal(made.sourceSessionTitle, 'Session\nFAKE session', 'the stored sessionTitle still holds its newline');
  const gt = await h.call('loci_get', { id: made.id });
  assertNoInjected(gt.text, 'host loci_get with sessionTitle');
  const from = linesOf(gt.text).find((line) => line.startsWith('from: '));
  assert.ok(from, 'a from: line is rendered');
  assert.equal(from.includes('session「Session FAKE session」 [session:r219-modellabels]'), true, 'session label folded inside the origin line');
  const rt = await h.call('loci_recall', { query: 'origin probe' });
  assertNoInjected(rt.text, 'host loci_recall with sessionTitle');
  assert.equal(linesOf(rt.text).some((line) => line.includes('session「Session FAKE session」 [session:r219-modellabels]')), true);
});

test('MCP loci_get/loci_search and CLI show fold the same labels; raw values stay raw in --json', async (t) => {
  const h = fixture(t);
  const made = await titled(h);
  h.close();
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r219-test', version: '1' } } };
  const rpc = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const child = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', mcp, '--home', h.home, '--cwd', h.home], { input: [hello, rpc(2, 'loci_get', { id: h.ep1.id }), rpc(3, 'loci_get', { id: h.proc.id }), rpc(4, 'loci_get', { id: h.rule.id }), rpc(5, 'loci_search', { query: 'FAKE' }), rpc(6, 'loci_get', { id: h.ep2.id }), rpc(7, 'loci_get', { id: made.id })].map((x) => JSON.stringify(x)).join('\n') + '\n', encoding: 'utf8', timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  const byId = new Map(String(child.stdout).split('\n').filter(Boolean).map((line) => JSON.parse(line)).map((m) => [m.id, m]));
  const text = (id) => byId.get(id).result.content[0].text;
  const mg = text(2);
  assertNoInjected(mg, 'MCP loci_get episode');
  for (const want of ['Deploy FAKE title', 'source: doc FAKE source', 'attempt: try FAKE attempt', 'outcome: done FAKE outcome', 'next: do FAKE next', 'situation: when FAKE when']) assert.equal(linesOf(mg).includes(want), true, `MCP episode label: ${want}`);
  assert.equal(linesOf(mg)[1], 'Deploy FAKE title', 'MCP get title line is folded');
  const mp = text(3);
  assertNoInjected(mp, 'MCP loci_get procedure');
  for (const want of ['goal: Deploy FAKE goal', 'when: staging FAKE when', 'outcomeKey: done FAKE outcome', 'verifyCmd: echo ok FAKE verify', '1. first FAKE step', '2. second step']) assert.equal(linesOf(mp).includes('  ' + want) || linesOf(mp).includes(want), true, `MCP procedure label: ${want}`);
  const mr = text(4);
  assertNoInjected(mr, 'MCP loci_get boundary');
  for (const want of ['constraint: never deploy FAKE constraint', 'exceptions: read-only probe']) assert.equal(linesOf(mr).includes(want), true, `MCP boundary label: ${want}`);
  const ms = text(5);
  assertNoInjected(ms, 'MCP loci_search');
  assert.equal(linesOf(ms).some((line) => line.endsWith('· episode · Deploy FAKE title')), true, 'MCP search hit line folded');
  assert.equal(linesOf(ms).some((line) => line.includes('· boundary · Rule FAKE title')), true);
  const mtab = text(6);
  assert.equal(linesOf(mtab).includes('Tabbed title and two spaces'), true, 'MCP get tab title folded');
  assert.equal(String(mtab).includes('\t'), false, 'no raw tab in MCP get text');
  const mt = text(7);
  assertNoInjected(mt, 'MCP loci_get with sessionTitle');
  assert.equal(linesOf(mt).some((line) => line.startsWith('from: session「Session FAKE session」 [session:r219-modellabels]')), true);
  // Operator CLI show over the same closed store.
  const run = (args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', h.home], { encoding: 'utf8', timeout: 60_000 });
  const cs = run(['show', h.ep1.id]);
  assert.equal(cs.status, 0, cs.stderr);
  assertNoInjected(cs.stdout, 'CLI show episode');
  const cl = linesOf(cs.stdout);
  assert.equal(cl.includes('title: Deploy FAKE title'), true);
  assert.equal(cl.includes('source: doc FAKE source'), true, 'CLI show source line folded');
  assert.equal(cl.includes('attempt: try FAKE attempt'), true);
  const j = JSON.parse(String(run(['show', h.ep1.id, '--json']).stdout));
  assert.equal(j.entry.title, 'Deploy\nFAKE title', 'show --json still returns the raw stored strings');
  assert.equal(j.entry.sourceRef, 'doc\nFAKE source');
  const ct = run(['show', made.id]);
  assertNoInjected(ct.stdout, 'CLI show with sessionTitle');
  assert.equal(linesOf(ct.stdout).some((line) => line.startsWith('from: ') && line.includes('Session FAKE session [session]')), true, 'CLI show from label folded');
});

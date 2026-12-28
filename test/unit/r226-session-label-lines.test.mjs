import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, configReader, fakeExec } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';

/**
 * Round 225 (8.6.176) — the session suffix printed after the evidence quote is a single-line label.
 *
 * Host loci_get, MCP loci_get and CLI show print `evidence: “…quote…” (session <sourceSession>)`. The quote and the
 * stored labels were folded in 8.6.169-8.6.171, but the trailing `(session …)` printed the stored sourceSession raw.
 * Store.write keeps sourceSession as supplied (imports / API / legacy rows), so a newline there split the evidence line
 * and forged a following label line in all three outputs.
 *
 * Observed on the 8.6.175 source with probe-session-label-r226.mjs (throwaway openTestStore home, real Store.write with
 * sourceSession 'sess-born\nFAKE host session' and quote 'observed\nFAKE quote', host tools through createTools, MCP
 * server over stdio, CLI show subprocess; canonical before/after exit 0, own stderr 0 bytes, cleanup removed,
 * loci-test-* residual 0):
 *   before: host loci_get 13 lines/256 chars with a forged line `FAKE host session)` (healthy session 12/238, 0 forged);
 *     MCP loci_get 14/233 with the same forged line (healthy 13/215); CLI show 20/529 with the forged line (healthy
 *     19/510). The evidence line ended at `(session sess-born` in all three.
 *   after: host 12/256, MCP 13/233, CLI 19/529 — one line, the evidence line ends
 *     `(session sess-born FAKE host session)` (host/MCP) or `(session sess-born FAKE host session)` after the
 *     JSON-escaped quote (CLI); healthy outputs byte-for-byte unchanged; stored sourceSession still raw.
 * Fix: one expression per file via the existing fold helpers — src/host/tools/tools.js `(session ${renderLine(entry.sourceSession)})`,
 * src/mcp/server.js `(session ${line(shown.sourceSession)})`, scripts/cli.mjs `(session ${titleLine(entry.sourceSession)})`.
 * Stored values, JSON outputs, structured tool values, bodies and quotes keep their existing form; other renderers are
 * unchanged.
 */
const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const SERVER = join(ROOT, 'src', 'mcp', 'server.js');
const CLI = join(ROOT, 'scripts', 'cli.mjs');
const FAKE_SESSION = 'sess-born\nFAKE host session';
const FORGED = (text) => String(text).split(/\r?\n/).filter((l) => /^FAKE /.test(l) || l === 'FAKE host session)');
function seed(opened) {
  const fields = { scope: 'workspace', scopeKey: opened.scopes.workspace, scopeLabel: 'workspace', trustSource: 'tool', evidence: { quote: 'observed\nFAKE quote' }, status: 'active' };
  const bad = opened.store.write({ ...fields, class: 'episode', title: 'Session label probe', body: 'Body.', whenCondition: 'w', attempt: 'a', outcome: 'o', next: 'n', sourceSession: FAKE_SESSION, sourceSessionTitle: 'Sess title' }).entry;
  const good = opened.store.write({ ...fields, class: 'episode', title: 'Healthy session probe', body: 'Body.', whenCondition: 'w', attempt: 'a', outcome: 'o', next: 'n', sourceSession: 'sess-clean-1', sourceSessionTitle: 'Clean title', evidence: { quote: 'observed clean' } }).entry;
  return { bad, good };
}
function mcpGet(home, id) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r226-test', version: '0' } } };
  const call = { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'loci_get', arguments: { id } } };
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', SERVER, '--home', home, '--cwd', home], { input: [hello, call].map((m) => JSON.stringify(m)).join('\n') + '\n', encoding: 'utf8', timeout: 40_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'mcp exits cleanly: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').filter(Boolean).map((l) => JSON.parse(l));
  return String(msgs.find((m) => m.id === 2)?.result?.content?.[0]?.text ?? '');
}
function cliShow(home, id) {
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'show', id, '--home', home], { encoding: 'utf8', timeout: 40_000 });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'cli show exits cleanly: ' + run.stderr.slice(0, 300));
  return run.stdout;
}

test('host loci_get folds a stored sourceSession on the evidence line and leaves healthy sessions unchanged', async (t) => {
  const opened = openTestStore(t);
  const { bad, good } = seed(opened);
  assert.equal(opened.store.get(bad.id).entry.sourceSession, FAKE_SESSION, 'stored sourceSession stays raw');
  const tools = Object.fromEntries(createTools({ store: opened.store, config: configReader(), log: undefined }).map((d) => [d.name, d]));
  const exec = fakeExec('session-r226-host', opened.home);
  const badValue = await tools.loci_get.execute({ id: bad.id }, exec);
  const badText = tools.loci_get.output.render({}, badValue)[0].text;
  assert.deepEqual(FORGED(badText), [], 'no forged whole lines');
  const badLines = badText.split(/\r?\n/);
  assert.equal(badLines.length, 12, 'one line per label, same count as the healthy entry');
  assert.ok(badLines.includes('evidence: “observed FAKE quote” (session sess-born FAKE host session)'), 'quote and session both folded');
  assert.equal(badText.split(/\r?\n/).some((l) => l.endsWith('(session sess-born')), false, 'no split evidence line');
  assert.equal(badValue.entry.sourceSession, FAKE_SESSION, 'structured value still raw');
  const goodValue = await tools.loci_get.execute({ id: good.id }, exec);
  const goodText = tools.loci_get.output.render({}, goodValue)[0].text;
  assert.equal(goodText.split(/\r?\n/).length, 12);
  assert.ok(goodText.split(/\r?\n/).includes('evidence: “observed clean” (session sess-clean-1)'), 'healthy output unchanged');
  assert.equal(goodText.includes('FAKE'), false);
});

test('MCP loci_get folds a stored sourceSession on the evidence line with no forged lines; healthy sessions unchanged', (t) => {
  const opened = openTestStore(t);
  const { bad, good } = seed(opened);
  const badText = mcpGet(opened.home, bad.id);
  assert.deepEqual(FORGED(badText), []);
  const badLines = badText.split(/\r?\n/);
  assert.equal(badLines.length, 13, 'same line count as the healthy entry');
  assert.ok(badLines.includes('evidence: “observed FAKE quote” (session sess-born FAKE host session)'));
  assert.equal(badLines.some((l) => l.endsWith('(session sess-born')), false);
  assert.equal(opened.store.get(bad.id).entry.sourceSession, FAKE_SESSION);
  const goodText = mcpGet(opened.home, good.id);
  const goodLines = goodText.split(/\r?\n/);
  assert.equal(goodLines.length, 13);
  assert.ok(goodLines.includes('evidence: “observed clean” (session sess-clean-1)'));
  assert.equal(goodText.includes('FAKE'), false);
});

test('CLI show folds a stored sourceSession (tabs, CR and repeated spaces too) and leaves healthy sessions unchanged', (t) => {
  const opened = openTestStore(t);
  const { bad, good } = seed(opened);
  const badText = cliShow(opened.home, bad.id);
  assert.deepEqual(FORGED(badText), []);
  const badLines = badText.split(/\r?\n/);
  assert.equal(badLines.length, 19, 'same line count as the healthy entry');
  assert.ok(badLines.includes('evidence: "observed\\nFAKE quote" (session sess-born FAKE host session)'), 'quote stays JSON-escaped, session folded');
  assert.equal(badLines.some((l) => l.endsWith('(session sess-born')), false);
  assert.equal(badLines.some((l) => l.includes('\t')), false);
  const goodText = cliShow(opened.home, good.id);
  const goodLines = goodText.split(/\r?\n/);
  assert.equal(goodLines.length, 19);
  assert.ok(goodLines.includes('evidence: "observed clean" (session sess-clean-1)'));
  assert.equal(goodText.includes('FAKE'), false);
  const fields = { scope: 'workspace', scopeKey: opened.scopes.workspace, scopeLabel: 'workspace', trustSource: 'tool', evidence: { quote: 'q' }, status: 'active' };
  const odd = opened.store.write({ ...fields, class: 'episode', title: 'Odd session label', body: 'Body.', whenCondition: 'w', attempt: 'a', outcome: 'o', next: 'n', sourceSession: 'Tabbed\r\nFAKE tab line\t\tend  session' }).entry;
  assert.equal(opened.store.get(odd.id).entry.sourceSession, 'Tabbed\r\nFAKE tab line\t\tend  session', 'stored value stays raw');
  const oddText = cliShow(opened.home, odd.id);
  assert.deepEqual(FORGED(oddText), []);
  assert.ok(oddText.split(/\r?\n/).includes('evidence: "q" (session Tabbed FAKE tab line end session)'));
  assert.equal(oddText.split(/\r?\n/).some((l) => l.includes('\t')), false);
});

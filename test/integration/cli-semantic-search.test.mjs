import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/** CLI surface of the opt-in semantic search (experimental, read-only). No real model/runtime is loaded here. */
const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function seed(home) {
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.5.0' });
  const scopes = resolveScopes({ sessionId: 'owner', cwd: home });
  store.write({ scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'episode', trustSource: 'user', title: '一条记忆', body: '正文内容。' });
  store.close();
}
function runCli(args) {
  try {
    return { code: 0, stdout: execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 }) };
  } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}

test('help lists semantic-search with its opt-in caveat', () => {
  const result = runCli(['help']);
  assert.match(result.stdout, /semantic-search --query "<text>" \[--mode hybrid\|semantic\]/);
  assert.match(result.stdout, /NOT used by loci_recall/);
});

test('semantic-search usage errors exit 2 before opening anything', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-semsearch-usage-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const missing = runCli(['semantic-search', '--home', home]);
  assert.equal(missing.code, 2);
  assert.match(String(missing.stderr), /usage: dsh-loci semantic-search/);
  const badMode = runCli(['semantic-search', '--query', 'x', '--mode', 'magic', '--home', home]);
  assert.equal(badMode.code, 2);
  assert.match(String(badMode.stderr), /must be 'hybrid' or 'semantic'/);
});

test('semantic-search without usable local assets fails clearly (exit 1, nothing written) and never falls back to the network', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-semsearch-assets-'));
  const empty = mkdtempSync(join(tmpdir(), 'loci-semsearch-empty-'));
  t.after(() => { rmSync(home, { recursive: true, force: true }); rmSync(empty, { recursive: true, force: true }); });
  seed(home);
  const text = runCli(['semantic-search', '--query', '记忆', '--mode', 'semantic', '--all', '--home', home, '--runtime-dir', empty, '--model-root', empty]);
  assert.equal(text.code, 1);
  assert.match(String(text.stderr), /semantic-search unavailable: semantic asset verification failed/);
  const json = runCli(['semantic-search', '--query', '记忆', '--mode', 'hybrid', '--all', '--json', '--home', home, '--runtime-dir', empty, '--model-root', empty]);
  assert.equal(json.code, 1);
  const parsed = JSON.parse(json.stdout);
  assert.equal(parsed.executed, false);
  assert.deepEqual(parsed.results, []);
  assert.match(parsed.error, /semantic asset verification failed/);
});

test('semantic-search with no memories in the searched scope says so without loading any model', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-semsearch-noscope-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  seed(home);
  // default scope is the current directory (this repo), while the seeded memory lives in the temp home's workspace scope
  const scoped = runCli(['semantic-search', '--query', '记忆', '--home', home]);
  assert.equal(scoped.code, 0, scoped.stderr);
  assert.match(scoped.stdout, /no active memories in this directory scope; pass --all/);
  const emptyHome = mkdtempSync(join(tmpdir(), 'loci-semsearch-emptyhome-'));
  t.after(() => rmSync(emptyHome, { recursive: true, force: true }));
  const none = runCli(['semantic-search', '--query', '记忆', '--all', '--home', emptyHome, '--json']);
  assert.equal(none.code, 0, none.stderr);
  const parsed = JSON.parse(none.stdout);
  assert.equal(parsed.returned, 0);
  assert.equal(parsed.candidates, 0);
});

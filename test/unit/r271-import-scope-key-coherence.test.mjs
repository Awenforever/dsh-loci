import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { importMarkdown } from '../../src/host/store/export.js';

/**
 * Round 271 (8.6.218) — markdown import requires the scope_key to belong to the document's scope.
 *
 * On the 8.6.217 source eight crafted documents imported 8, skipped 0, errors []:
 *   - scope: "global" without a scope_key landed under scope global in the caller's fallback bucket
 *     (workspace:imported)
 *   - scope: "workspace" with scope_key: "global:" imported into the GLOBAL bucket while still calling itself a
 *     workspace entry; scope: "global" with a workspace: key did the reverse
 *   - scope_key: "project:abc" without a scope line resolved to the workspace default with a project key
 * Every scope key in this codebase is `<kind>:...` (session:<id>, workspace:<hash>, project:<hash>, global:), so the
 * resolved key must start with the resolved scope's prefix. Keyless legacy documents keep using the fallback key when
 * that key belongs to the default workspace scope.
 */

function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r271-import-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.217' });
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home, scopes: resolveScopes({ sessionId: 'r271-import', cwd: home }) };
}

function writeDoc(dir, name, fields) {
  const lines = ['---', 'format: 2', `title: ${JSON.stringify(name)}`, 'status: "active"', 'class: "episode"', ...fields.map(([key, value]) => `${key}: ${value}`), '---', '', `${name} body`, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

const entryByTitle = (store, title) => {
  const row = store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = ?").get(title);
  return row === undefined ? undefined : store.get(row.id).entry;
};

test('import refuses a named scope whose key would fall back to another scope bucket, and keeps keyless workspace / null-scope / legacy documents', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r271-named-scope');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'r271 global-no-key.md', [['scope', '"global"']]);
  writeDoc(dir, 'r271 project-no-key.md', [['scope', '"project"']]);
  writeDoc(dir, 'r271 workspace-no-key.md', [['scope', '"workspace"']]);
  writeDoc(dir, 'r271 null-scope-no-key.md', [['scope', 'null']]);
  writeDoc(dir, 'r271 legacy.md', []);
  writeDoc(dir, 'r271 global.md', [['scope', '"global"'], ['scope_key', '"global:"']]);
  writeDoc(dir, 'r271 workspace.md', [['scope', '"workspace"'], ['scope_key', JSON.stringify(scopes.workspace)]]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 5, 'keyless workspace documents, the null scope, the legacy document and both matched pairs import');
  assert.equal(result.skipped, 2, 'global and project documents without a scope_key are skipped');
  assert.equal(result.errors.length, 2);
  assert.deepEqual(result.errors.map((entry) => entry.error).sort(), ['scope_key must start with "global:"', 'scope_key must start with "project:"']);

  assert.equal(entryByTitle(store, 'r271 workspace-no-key.md').scopeKey, 'workspace:imported', 'scope workspace may use the workspace fallback key');
  assert.equal(entryByTitle(store, 'r271 null-scope-no-key.md').scope, 'workspace');
  assert.equal(entryByTitle(store, 'r271 legacy.md').scopeKey, 'workspace:imported');
  assert.equal(entryByTitle(store, 'r271 global.md').scope, 'global');
  assert.equal(entryByTitle(store, 'r271 global.md').scopeKey, 'global:');
  assert.equal(entryByTitle(store, 'r271 global-no-key.md'), undefined, 'a global document is never silently placed in the workspace fallback bucket');
  assert.equal(entryByTitle(store, 'r271 project-no-key.md'), undefined);
});

test('import refuses a scope_key whose kind prefix does not match the resolved scope, and keeps matching pairs', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r271-mismatch');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'r271 ws-global-key.md', [['scope', '"workspace"'], ['scope_key', '"global:"']]);
  writeDoc(dir, 'r271 global-ws-key.md', [['scope', '"global"'], ['scope_key', JSON.stringify(scopes.workspace)]]);
  writeDoc(dir, 'r271 project-nocolon.md', [['scope', '"project"'], ['scope_key', '"project"']]);
  writeDoc(dir, 'r271 no-scope-project-key.md', [['scope_key', '"project:abc"']]);
  writeDoc(dir, 'r271 session.md', [['scope', '"session"'], ['scope_key', '"session:r271"']]);
  writeDoc(dir, 'r271 project.md', [['scope', '"project"'], ['scope_key', '"project:abc"']]);
  writeDoc(dir, 'r271 workspace-keyless-scope.md', [['scope_key', JSON.stringify(scopes.workspace)]]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'the session pair, the project pair and a workspace key under the default scope import');
  assert.equal(result.skipped, 4, 'the four mismatched keys are skipped');
  assert.deepEqual(result.errors.map((entry) => entry.error).sort(), [
    'scope_key must start with "global:"',
    'scope_key must start with "project:"',
    'scope_key must start with "workspace:"',
    'scope_key must start with "workspace:"',
  ]);
  for (const title of ['r271 ws-global-key.md', 'r271 global-ws-key.md', 'r271 project-nocolon.md', 'r271 no-scope-project-key.md']) {
    assert.equal(entryByTitle(store, title), undefined, `${title} is not imported into a mislabelled bucket`);
  }
  assert.equal(entryByTitle(store, 'r271 ws-global-key.md'), undefined, 'a workspace document never lands in the global bucket');
  assert.equal(entryByTitle(store, 'r271 session.md').scope, 'session');
  assert.equal(entryByTitle(store, 'r271 project.md').scope, 'project');
  assert.equal(entryByTitle(store, 'r271 workspace-keyless-scope.md').scope, 'workspace');
});

test('import applies the same rule to the caller fallback key: keyless legacy documents import only under a workspace-prefixed fallback', (t) => {
  const { store, paths } = freshStore(t);
  const dir = join(paths.root, 'manual-r271-fallback');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'r271 legacy-a.md', []);
  writeDoc(dir, 'r271 legacy-b.md', [['title2', 'ignored']]);
  writeDoc(dir, 'r271 project-declared.md', [['scope', '"project"'], ['scope_key', '"project:abc"']]);

  const ok = importMarkdown(store, paths, { dir, scopeKey: 'workspace:custom', scopeLabel: 'custom' });
  assert.equal(ok.imported, 3, 'the keyless documents use the workspace-prefixed caller fallback and the declared project pair imports');
  assert.equal(ok.skipped, 0);
  assert.equal(entryByTitle(store, 'r271 legacy-a.md').scopeKey, 'workspace:custom');
  assert.equal(entryByTitle(store, 'r271 legacy-b.md').scopeKey, 'workspace:custom');
  assert.equal(entryByTitle(store, 'r271 project-declared.md').scopeKey, 'project:abc');

  const dir2 = join(paths.root, 'manual-r271-fallback-bad');
  mkdirSync(dir2, { recursive: true });
  writeDoc(dir2, 'r271 legacy-c.md', []);
  const bad = importMarkdown(store, paths, { dir: dir2, scopeKey: 'project:xyz', scopeLabel: 'xyz' });
  assert.equal(bad.imported, 0, 'a project fallback key cannot place a keyless document under the default workspace scope');
  assert.equal(bad.skipped, 1);
  assert.deepEqual(bad.errors.map((entry) => entry.error), ['scope_key must start with "workspace:"']);
});

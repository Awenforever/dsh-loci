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
 * Round 269 (8.6.216) — markdown import validates the document envelope fields it reads.
 *
 * On the 8.6.215 source a probe of eight crafted documents imported 8, skipped 0, errors []:
 *   - scope: "workspce" (a typo) and scope: 5 were silently imported under the workspace scope
 *   - scope_key: 5 silently fell back to the fallbackScopeKey bucket ("workspace:imported")
 *   - archived: "true" imported active, pinned: 1 imported unpinned
 *   - evidence_quote: 123 lost the quote (""), source_ref: 123 lost the citation (null)
 * A previous round made present class / scalar class fields refuse the file (8.6.215 / round 268); this does the
 * same for the envelope: scope, scope_key, archived, pinned, evidence_quote, source_ref and path.
 */

function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r269-import-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.215' });
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home, scopes: resolveScopes({ sessionId: 'r269-import', cwd: home }) };
}

function writeDoc(dir, name, title, fields) {
  const lines = ['---', 'format: 2', `id: ${JSON.stringify(`m_r269${name.replace(/\W+/g, '').slice(0, 18)}`)}`, 'revision: 1', ...fields.map(([key, value]) => `${key}: ${value}`), `title: ${JSON.stringify(title)}`, 'status: "active"', 'class: "episode"', 'trust_source: "user"', '---', '', `${name} body`, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

const entryByTitle = (store, title) => {
  const row = store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = ?").get(title);
  return row === undefined ? undefined : store.get(row.id).entry;
};

test('import refuses an unknown or non-string scope instead of importing it under workspace, and keeps a missing or null scope as the legacy workspace default', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r269-scope');
  mkdirSync(dir, { recursive: true });
  const wk = ['scope_key', JSON.stringify(scopes.workspace)];
  writeDoc(dir, 'bad-scope.md', 'r269 typo scope', [['scope', '"workspce"'], wk]);
  writeDoc(dir, 'upper-scope.md', 'r269 upper scope', [['scope', '"Workspace"'], wk]);
  writeDoc(dir, 'numeric-scope.md', 'r269 numeric scope', [['scope', '5'], wk]);
  writeDoc(dir, 'null-scope.md', 'r269 null scope', [['scope', 'null'], wk]);
  writeDoc(dir, 'no-scope.md', 'r269 no scope', [wk]);
  writeDoc(dir, 'project-scope.md', 'r269 project scope', [['scope', '"project"'], ['scope_key', '"project:abc"']]);
  writeDoc(dir, 'global-scope.md', 'r269 global scope', [['scope', '"global"'], ['scope_key', '"global:everyone"']]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 4, 'the two scope-less legacy documents and both valid scopes import');
  assert.equal(result.skipped, 3, 'the typo, wrong-case and numeric scope documents are skipped');
  assert.equal(result.errors.length, 3);
  for (const entry of result.errors) assert.equal(entry.error, 'scope must be one of session, workspace, project or global');

  assert.equal(entryByTitle(store, 'r269 typo scope'), undefined, 'a typo scope is not silently imported as workspace');
  assert.equal(entryByTitle(store, 'r269 upper scope'), undefined);
  assert.equal(entryByTitle(store, 'r269 numeric scope'), undefined);
  const nullScope = entryByTitle(store, 'r269 null scope');
  assert.equal(nullScope.scope, 'workspace', 'an explicit null scope keeps the legacy workspace default');
  assert.equal(entryByTitle(store, 'r269 no scope').scope, 'workspace', 'a document without a scope keeps the legacy workspace default');
  const project = entryByTitle(store, 'r269 project scope');
  assert.equal(project.scope, 'project');
  assert.equal(project.scopeKey, 'project:abc');
  assert.equal(entryByTitle(store, 'r269 global scope').scope, 'global');
});

test('import refuses a non-string or empty scope_key instead of falling back to the default bucket, and keeps a missing or null scope_key as that fallback', (t) => {
  const { store, paths } = freshStore(t);
  const dir = join(paths.root, 'manual-r269-scope-key');
  mkdirSync(dir, { recursive: true });
  const ws = ['scope', '"workspace"'];
  writeDoc(dir, 'numeric-key.md', 'r269 numeric scope key', [ws, ['scope_key', '5']]);
  writeDoc(dir, 'empty-key.md', 'r269 empty scope key', [ws, ['scope_key', '""']]);
  writeDoc(dir, 'array-key.md', 'r269 array scope key', [ws, ['scope_key', '["x"]']]);
  writeDoc(dir, 'valid-key.md', 'r269 valid scope key', [ws, ['scope_key', '"workspace:xyz"']]);
  writeDoc(dir, 'missing-key.md', 'r269 missing scope key', [ws]);
  writeDoc(dir, 'null-key.md', 'r269 null scope key', [ws, ['scope_key', 'null']]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'the valid key and the missing/null key documents import');
  assert.equal(result.skipped, 3, 'the numeric, empty and array scope_key documents are skipped');
  assert.equal(result.errors.length, 3);
  for (const entry of result.errors) assert.equal(entry.error, 'scope_key must be a non-empty string');

  assert.equal(entryByTitle(store, 'r269 valid scope key').scopeKey, 'workspace:xyz');
  assert.equal(entryByTitle(store, 'r269 missing scope key').scopeKey, 'workspace:imported', 'a document without scope_key keeps the fallback bucket');
  assert.equal(entryByTitle(store, 'r269 null scope key').scopeKey, 'workspace:imported', 'an explicit null scope_key keeps the fallback bucket');
  assert.equal(entryByTitle(store, 'r269 numeric scope key'), undefined);
  assert.equal(entryByTitle(store, 'r269 empty scope key'), undefined);
});

test('import refuses non-boolean archived / pinned flags instead of silently importing active / unpinned', (t) => {
  const { store, paths } = freshStore(t);
  const dir = join(paths.root, 'manual-r269-flags');
  mkdirSync(dir, { recursive: true });
  const ws = ['scope', '"workspace"'];
  writeDoc(dir, 'str-archived.md', 'r269 string archived', [ws, ['archived', '"true"']]);
  writeDoc(dir, 'num-archived.md', 'r269 numeric archived', [ws, ['archived', '1']]);
  writeDoc(dir, 'str-pinned.md', 'r269 string pinned', [ws, ['pinned', '"true"']]);
  writeDoc(dir, 'num-pinned.md', 'r269 numeric pinned', [ws, ['pinned', '1']]);
  writeDoc(dir, 'true-flags.md', 'r269 true flags', [ws, ['archived', 'true'], ['pinned', 'true']]);
  writeDoc(dir, 'false-flags.md', 'r269 false flags', [ws, ['archived', 'false'], ['pinned', 'false']]);
  writeDoc(dir, 'legacy.md', 'r269 legacy flags', [ws]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'the true, false and legacy flag documents import');
  assert.equal(result.skipped, 4, 'the string and numeric flag documents are skipped');
  assert.equal(result.errors.filter((entry) => entry.error === 'archived must be a boolean').length, 2);
  assert.equal(result.errors.filter((entry) => entry.error === 'pinned must be a boolean').length, 2);

  const trueFlags = entryByTitle(store, 'r269 true flags');
  assert.notEqual(trueFlags.archivedAt, null, 'archived: true still restores the archived state');
  assert.equal(trueFlags.pinned, true);
  const falseFlags = entryByTitle(store, 'r269 false flags');
  assert.equal(falseFlags.archivedAt, null);
  assert.equal(falseFlags.pinned, false);
  const legacy = entryByTitle(store, 'r269 legacy flags');
  assert.equal(legacy.archivedAt, null, 'a document without archived imports active');
  assert.equal(legacy.pinned, false, 'a document without pinned imports unpinned');
  assert.equal(entryByTitle(store, 'r269 string archived'), undefined);
  assert.equal(entryByTitle(store, 'r269 numeric pinned'), undefined);
});

test('import refuses non-string evidence_quote / source_ref / path instead of dropping the quote, citation or origin path', (t) => {
  const { store, paths } = freshStore(t);
  const dir = join(paths.root, 'manual-r269-citation');
  mkdirSync(dir, { recursive: true });
  const ws = ['scope', '"workspace"'];
  writeDoc(dir, 'num-quote.md', 'r269 numeric evidence quote', [ws, ['evidence_quote', '123']]);
  writeDoc(dir, 'num-ref.md', 'r269 numeric source ref', [ws, ['source_ref', '123']]);
  writeDoc(dir, 'num-path.md', 'r269 numeric path', [ws, ['path', '123']]);
  writeDoc(dir, 'valid.md', 'r269 valid citation', [ws, ['evidence_quote', '"r269 quote"'], ['source_ref', '"r269-ref"'], ['path', '"device:x/agent:y/"']]);
  writeDoc(dir, 'nulls.md', 'r269 null citation', [ws, ['evidence_quote', 'null'], ['source_ref', 'null'], ['path', 'null']]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 2, 'the valid and null-valued documents import');
  assert.equal(result.skipped, 3, 'the numeric quote / ref / path documents are skipped');
  const messages = result.errors.map((entry) => entry.error).sort();
  assert.deepEqual(messages, ['evidence_quote must be a string', 'path must be a string', 'source_ref must be a string']);

  const valid = entryByTitle(store, 'r269 valid citation');
  assert.equal(valid.evidence.quote, 'r269 quote', 'the evidence quote is restored');
  assert.equal(valid.sourceRef, 'r269-ref', 'the citation is restored');
  assert.equal(valid.lineage.derivesFrom.originPath, 'device:x/agent:y/', 'the exported origin path is kept as import ancestry');
  const nulls = entryByTitle(store, 'r269 null citation');
  assert.equal(nulls.evidence.quote, '');
  assert.equal(nulls.sourceRef, null);
  assert.equal(nulls.lineage.derivesFrom.originPath, null);
  assert.equal(entryByTitle(store, 'r269 numeric evidence quote'), undefined);
  assert.equal(entryByTitle(store, 'r269 numeric source ref'), undefined);
  assert.equal(entryByTitle(store, 'r269 numeric path'), undefined);
});

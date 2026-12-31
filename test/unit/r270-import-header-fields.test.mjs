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
 * Round 270 (8.6.217) — markdown import validates the document header fields title / status / format.
 *
 * On the 8.6.216 source a probe of seven crafted documents imported 5, skipped 2, errors []:
 *   - title: 12345 (and a missing title) were skipped silently — skipped counted, errors empty — so the caller
 *     could not tell why nothing imported
 *   - format: 3 was read with format-2 rules (the parser treats any number >= 2 as the current format)
 *   - status: 5 (a number) imported as active; only the exact strings deleted / superseded are recognised
 * Earlier rounds made list fields, class, scalar class fields and envelope fields refuse the file (8.6.213-8.6.216);
 * this closes the remaining header fields: a present non-string title, a present non-string status and a present
 * format other than 1 / 2 are reported and skipped instead of being silently skipped or read under the wrong rules.
 */

function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r270-import-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.216' });
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home, scopes: resolveScopes({ sessionId: 'r270-import', cwd: home }) };
}

function writeDoc(dir, name, fields) {
  const lines = ['---', `id: ${JSON.stringify(`m_r270${name.replace(/\W+/g, '').slice(0, 18)}`)}`, 'revision: 1', ...fields, 'class: "episode"', 'trust_source: "user"', '---', '', `${name} body`, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

const entryByTitle = (store, title) => {
  const row = store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = ?").get(title);
  return row === undefined ? undefined : store.get(row.id).entry;
};

test('import reports a non-string title as an error instead of silently skipping the document, and keeps a missing or null title as a silent foreign-document skip', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r270-title');
  mkdirSync(dir, { recursive: true });
  const rest = ['format: 2', 'scope: "workspace"', `scope_key: ${JSON.stringify(scopes.workspace)}`, 'status: "active"'];
  writeDoc(dir, 'numeric-title.md', [...rest, 'title: 12345']);
  writeDoc(dir, 'array-title.md', [...rest, 'title: ["x"]']);
  writeDoc(dir, 'bool-title.md', [...rest, 'title: true']);
  writeDoc(dir, 'null-title.md', [...rest, 'title: null']);
  writeDoc(dir, 'missing-title.md', [...rest]);
  writeDoc(dir, 'good-title.md', [...rest, 'title: "r270 good title"']);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 1, 'only the document with a string title imports');
  assert.equal(result.skipped, 5, 'the three wrong-type titles and the two title-less documents are skipped');
  assert.equal(result.errors.length, 3, 'each wrong-type title is reported, not hidden behind a silent skip');
  for (const entry of result.errors) assert.equal(entry.error, 'title must be a string');
  assert.equal(entryByTitle(store, 'r270 good title')?.title, 'r270 good title');
  assert.equal(store.db.prepare("SELECT COUNT(*) AS n FROM memory WHERE trust_source = 'import'").get().n, 1);
});

test('import refuses a non-string status and keeps deleted / superseded as silent skips, legacy string statuses as active', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r270-status');
  mkdirSync(dir, { recursive: true });
  const ws = ['format: 2', 'scope: "workspace"', `scope_key: ${JSON.stringify(scopes.workspace)}`];
  const doc = (name, title, statusLine) => writeDoc(dir, name, [...ws, `title: ${JSON.stringify(title)}`, ...(statusLine === undefined ? [] : [statusLine])]);
  doc('numeric-status.md', 'r270 numeric status', 'status: 5');
  doc('bool-status.md', 'r270 bool status', 'status: true');
  doc('array-status.md', 'r270 array status', 'status: ["active"]');
  doc('deleted-status.md', 'r270 deleted status', 'status: "deleted"');
  doc('superseded-status.md', 'r270 superseded status', 'status: "superseded"');
  doc('verified-status.md', 'r270 verified status', 'status: "verified"');
  doc('bogus-status.md', 'r270 bogus status', 'status: "bogus"');
  doc('absent-status.md', 'r270 absent status', undefined);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'the legacy string statuses and the status-less document import as active');
  assert.equal(result.skipped, 5, 'three wrong-type statuses plus the two tombstones are skipped');
  assert.equal(result.errors.length, 3);
  for (const entry of result.errors) assert.equal(entry.error, 'status must be a string');
  for (const title of ['r270 verified status', 'r270 bogus status', 'r270 absent status']) {
    assert.equal(entryByTitle(store, title)?.status, 'active', `${title} imports active as before`);
  }
  assert.equal(entryByTitle(store, 'r270 numeric status'), undefined);
  assert.equal(entryByTitle(store, 'r270 bool status'), undefined);
  assert.equal(entryByTitle(store, 'r270 array status'), undefined);
});

test('import refuses an unsupported or non-numeric format instead of reading it as format 2 or 1, and keeps format 1, 2 and a missing format', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r270-format');
  mkdirSync(dir, { recursive: true });
  const doc = (name, title, formatLine) => writeDoc(dir, name, [...(formatLine === undefined ? [] : [formatLine]), 'scope: "workspace"', `scope_key: ${JSON.stringify(scopes.workspace)}`, `title: ${JSON.stringify(title)}`, 'status: "active"']);
  doc('format-3.md', 'r270 format 3', 'format: 3');
  doc('format-string.md', 'r270 format string', 'format: "2"');
  doc('format-bool.md', 'r270 format bool', 'format: true');
  doc('format-zero.md', 'r270 format zero', 'format: 0');
  doc('format-1.md', 'r270 format 1', 'format: 1');
  doc('format-2.md', 'r270 format 2', 'format: 2');
  doc('format-missing.md', 'r270 format missing', undefined);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'format 1, format 2 and a format-less legacy document import');
  assert.equal(result.skipped, 4, 'the out-of-range and non-numeric format documents are skipped');
  assert.equal(result.errors.length, 4);
  for (const entry of result.errors) assert.equal(entry.error, 'format must be 1 or 2');
  for (const title of ['r270 format 1', 'r270 format 2', 'r270 format missing']) {
    assert.equal(entryByTitle(store, title)?.title, title);
  }
  assert.equal(entryByTitle(store, 'r270 format 3'), undefined);
  assert.equal(entryByTitle(store, 'r270 format string'), undefined);
  assert.equal(entryByTitle(store, 'r270 format bool'), undefined);
  assert.equal(entryByTitle(store, 'r270 format zero'), undefined);
});

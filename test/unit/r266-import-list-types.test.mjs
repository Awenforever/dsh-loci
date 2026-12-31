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
 * Round 266 (8.6.213) — markdown import refuses non-string exception / step items instead of coercing them.
 *
 * importMarkdown read `front.exceptions` and `front.steps` with `Array.isArray(...) ? ...map((item) => String(item)) : []`
 * (and silently dropped a present non-array), so a hand-written or edited document with `exceptions: [null, 123, true,
 * {"x":1}]` imported the strings ["null","123","true","[object Object]"], and `steps: ["ok", 5, null]` imported
 * ["ok","5","null"]. The boundary algebra (8.6.210 / round 263), the host tools and the MCP write facade already refuse
 * non-string items; the import path is the remaining coercing entry.
 */

function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r266-import-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.212' });
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home, scopes: resolveScopes({ sessionId: 'r266-import', cwd: home }) };
}

function writeDoc(dir, name, fields) {
  const lines = ['---', 'format: 2', ...fields.map(([key, value]) => `${key}: ${value}`), '---', '', `${name} body`, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

const baseFields = (scopes, title, cls) => [
  ['id', JSON.stringify(`m_r266${title.replace(/\W+/g, '').slice(0, 18)}`)],
  ['revision', '1'],
  ['scope', '"workspace"'],
  ['scope_key', JSON.stringify(scopes.workspace)],
  ['title', JSON.stringify(title)],
  ['status', '"active"'],
  ['class', `"${cls}"`],
  ['trust_source', '"user"'],
];

test('import refuses a boundary document whose exceptions are non-string or non-array, and keeps importing valid siblings', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r266-exceptions');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'non-string.md', [
    ...baseFields(scopes, 'r266 boundary non-string exceptions', 'boundary'),
    ['when_condition', '"must keep r266 boundary intact"'],
    ['strength', '"hard"'],
    ['exceptions', '[null, 123, true, {"x":1}]'],
  ]);
  writeDoc(dir, 'non-array.md', [
    ...baseFields(scopes, 'r266 boundary non-array exceptions', 'boundary'),
    ['when_condition', '"must keep r266 boundary intact"'],
    ['strength', '"hard"'],
    ['exceptions', '"not-an-array"'],
  ]);
  writeDoc(dir, 'valid.md', [
    ...baseFields(scopes, 'r266 boundary valid exceptions', 'boundary'),
    ['when_condition', '"must keep r266 boundary intact"'],
    ['strength', '"hard"'],
    ['exceptions', '[" one ", "two"]'],
  ]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 1, 'only the valid document imports');
  assert.equal(result.skipped, 2, 'the two malformed documents are skipped, not coerced');
  assert.equal(result.errors.length, 2);
  for (const entry of result.errors) assert.equal(entry.error, 'exceptions must be an array of strings');

  const rows = store.db.prepare("SELECT title, exceptions FROM memory WHERE trust_source = 'import' ORDER BY title").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'r266 boundary valid exceptions');
  assert.deepEqual(JSON.parse(rows[0].exceptions), [' one ', 'two'], 'string exceptions keep their exact stored text');

  // A document without an exceptions line (older export) still imports with the empty list.
  const legacyDir = join(paths.root, 'manual-r266-legacy');
  mkdirSync(legacyDir, { recursive: true });
  writeDoc(legacyDir, 'legacy.md', [
    ...baseFields(scopes, 'r266 boundary legacy exceptions', 'boundary'),
    ['when_condition', '"must keep r266 boundary intact"'],
    ['strength', '"hard"'],
  ]);
  const legacy = importMarkdown(store, paths, { dir: legacyDir });
  assert.equal(legacy.imported, 1);
  assert.deepEqual(legacy.errors, []);
  const legacyRow = store.db.prepare("SELECT exceptions FROM memory WHERE trust_source = 'import' AND title = ?").get('r266 boundary legacy exceptions');
  assert.deepEqual(JSON.parse(legacyRow.exceptions), []);
});

test('import refuses a procedure document whose steps are non-string or non-array, and keeps valid and legacy step lists', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r266-steps');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'non-string.md', [
    ...baseFields(scopes, 'r266 procedure non-string steps', 'procedure'),
    ['goal', '"r266 procedure goal"'],
    ['outcome_key', '"r266 outcome"'],
    ['verify_cmd', '"echo r266"'],
    ['steps', '["ok", 5, null]'],
  ]);
  writeDoc(dir, 'non-array.md', [
    ...baseFields(scopes, 'r266 procedure non-array steps', 'procedure'),
    ['goal', '"r266 procedure goal"'],
    ['outcome_key', '"r266 outcome"'],
    ['verify_cmd', '"echo r266"'],
    ['steps', '"not-an-array"'],
  ]);
  writeDoc(dir, 'valid.md', [
    ...baseFields(scopes, 'r266 procedure valid steps', 'procedure'),
    ['goal', '"r266 procedure goal"'],
    ['outcome_key', '"r266 outcome"'],
    ['verify_cmd', '"echo r266"'],
    ['steps', '[" step one ", "step two"]'],
  ]);
  writeDoc(dir, 'legacy.md', [
    ...baseFields(scopes, 'r266 procedure legacy steps', 'procedure'),
    ['goal', '"r266 procedure goal"'],
    ['outcome_key', '"r266 outcome"'],
    ['verify_cmd', '"echo r266"'],
  ]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 2, 'the valid and legacy documents import');
  assert.equal(result.skipped, 2, 'the two malformed documents are skipped, not coerced');
  assert.equal(result.errors.length, 2);
  for (const entry of result.errors) assert.equal(entry.error, 'steps must be an array of strings');

  const validRow = store.db.prepare("SELECT steps FROM memory WHERE trust_source = 'import' AND title = ?").get('r266 procedure valid steps');
  assert.deepEqual(JSON.parse(validRow.steps), [' step one ', 'step two'], 'string steps keep their exact stored text');
  const legacyRow = store.db.prepare("SELECT steps FROM memory WHERE trust_source = 'import' AND title = ?").get('r266 procedure legacy steps');
  assert.deepEqual(JSON.parse(legacyRow.steps ?? '[]'), []);
});

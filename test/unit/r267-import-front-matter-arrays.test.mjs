import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { fromMarkdown, importMarkdown } from '../../src/host/store/export.js';

/**
 * Round 267 (8.6.214) — a malformed front-matter array is refused, not silently turned into an empty list.
 *
 * fromMarkdown parsed a value starting with `[` inside try/catch and fell back to `front[key] = []` on a JSON syntax
 * error. The empty array was indistinguishable from a real `[]`, so a hand-edited document with `exceptions:
 * ["valid waiver", ` imported a boundary with no exceptions, `steps: ["step one", ` a procedure with no steps, and
 * `tags: [alpha, beta]` (unquoted) an entry with no tags — imported, skipped 0, errors []. `tags` / `entities` also
 * dropped a present non-array silently, and a non-string tag item was coerced by the store (`cleanTag(String(tag))`).
 * 8.6.213 / round 266 refused non-string and non-array exceptions/steps; this is the same rule for the malformed JSON
 * that the parser used to hide, plus tags / entities on every class.
 */

function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r267-import-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.213' });
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home, scopes: resolveScopes({ sessionId: 'r267-import', cwd: home }) };
}

function writeDoc(dir, name, fields) {
  const lines = ['---', 'format: 2', ...fields.map(([key, value]) => `${key}: ${value}`), '---', '', `${name} body`, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

const baseFields = (scopes, title, cls) => [
  ['id', JSON.stringify(`m_r267${title.replace(/\W+/g, '').slice(0, 18)}`)],
  ['revision', '1'],
  ['scope', '"workspace"'],
  ['scope_key', JSON.stringify(scopes.workspace)],
  ['title', JSON.stringify(title)],
  ['status', '"active"'],
  ['class', `"${cls}"`],
  ['trust_source', '"user"'],
];

test('fromMarkdown keeps a malformed bracket value as its raw text instead of fabricating an empty array', () => {
  const parsed = fromMarkdown(['---', 'format: 2', 'tags: [alpha, beta]', 'title: "r267 raw bracket"', '---', '', 'r267 body', ''].join('\n'));
  assert.equal(parsed.front.tags, '[alpha, beta]', 'an unparseable bracket value is not replaced with []');
  assert.deepEqual(fromMarkdown(['---', 'tags: []', '---', '', 'body', ''].join('\n')).front.tags, [], 'a real empty array still parses as []');
  assert.deepEqual(fromMarkdown(['---', 'exceptions: ["one", "two"]', '---', '', 'body', ''].join('\n')).front.exceptions, ['one', 'two']);
});

test('import refuses malformed JSON arrays in exceptions / steps / tags / entities instead of importing empty lists, and imports valid siblings', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r267-malformed');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'bad-exceptions.md', [
    ...baseFields(scopes, 'r267 boundary malformed exceptions', 'boundary'),
    ['when_condition', '"must keep r267 boundary intact"'],
    ['strength', '"hard"'],
    ['exceptions', '["valid waiver", '],
  ]);
  writeDoc(dir, 'bad-steps.md', [
    ...baseFields(scopes, 'r267 procedure malformed steps', 'procedure'),
    ['goal', '"r267 procedure goal"'],
    ['outcome_key', '"r267 outcome"'],
    ['verify_cmd', '"echo r267"'],
    ['steps', '["step one", '],
  ]);
  writeDoc(dir, 'bad-tags.md', [
    ...baseFields(scopes, 'r267 episode malformed tags', 'episode'),
    ['tags', '[alpha, beta]'],
  ]);
  writeDoc(dir, 'bad-entities.md', [
    ...baseFields(scopes, 'r267 episode malformed entities', 'episode'),
    ['entities', '[deploy'],
  ]);
  writeDoc(dir, 'valid.md', [
    ...baseFields(scopes, 'r267 episode valid lists', 'episode'),
    ['tags', '["alpha", "beta"]'],
    ['entities', '["deploy"]'],
  ]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 1, 'only the valid document imports');
  assert.equal(result.skipped, 4, 'the four malformed documents are skipped, not imported with empty lists');
  const byMessage = Object.fromEntries(result.errors.map((entry) => [entry.error, 0]));
  assert.deepEqual(Object.keys(byMessage).sort(), [
    'entities must be an array of strings',
    'exceptions must be an array of strings',
    'steps must be an array of strings',
    'tags must be an array of strings',
  ]);

  const rows = store.db.prepare("SELECT title, tags, entities FROM memory WHERE trust_source = 'import' ORDER BY title").all();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].title, 'r267 episode valid lists');
  assert.deepEqual(JSON.parse(rows[0].tags), ['alpha', 'beta']);
  assert.deepEqual(JSON.parse(rows[0].entities).map((entity) => entity.name), ['deploy']);
});

test('import refuses non-string tag / entity items instead of letting the store coerce or drop them, and keeps missing lists as []', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r267-items');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'bad-tags-items.md', [
    ...baseFields(scopes, 'r267 episode non-string tags', 'episode'),
    ['tags', '["ok", 5, null]'],
  ]);
  writeDoc(dir, 'bad-entities-items.md', [
    ...baseFields(scopes, 'r267 episode non-string entities', 'episode'),
    ['entities', '["ok", {"name":"x"}]'],
  ]);
  writeDoc(dir, 'non-array-tags.md', [
    ...baseFields(scopes, 'r267 episode non-array tags', 'episode'),
    ['tags', '"alpha"'],
  ]);
  writeDoc(dir, 'valid.md', [
    ...baseFields(scopes, 'r267 episode valid item lists', 'episode'),
    ['tags', '["alpha", "beta"]'],
    ['entities', '["deploy"]'],
  ]);
  writeDoc(dir, 'legacy.md', [
    ...baseFields(scopes, 'r267 episode legacy lists', 'episode'),
  ]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 2, 'the valid and legacy documents import');
  assert.equal(result.skipped, 3, 'the three malformed documents are skipped, not coerced');
  assert.equal(result.errors.filter((entry) => entry.error === 'tags must be an array of strings').length, 2);
  assert.equal(result.errors.filter((entry) => entry.error === 'entities must be an array of strings').length, 1);

  const valid = store.db.prepare("SELECT tags, entities FROM memory WHERE trust_source = 'import' AND title = ?").get('r267 episode valid item lists');
  assert.deepEqual(JSON.parse(valid.tags), ['alpha', 'beta']);
  assert.deepEqual(JSON.parse(valid.entities).map((entity) => entity.name), ['deploy']);
  const legacy = store.db.prepare("SELECT tags, entities FROM memory WHERE trust_source = 'import' AND title = ?").get('r267 episode legacy lists');
  assert.deepEqual(JSON.parse(legacy.tags), [], 'a document without tags still imports with []');
  assert.deepEqual(JSON.parse(legacy.entities), [], 'a document without entities still imports with []');
});

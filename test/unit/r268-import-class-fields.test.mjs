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
 * Round 268 (8.6.215) — markdown import validates the document's class and its class-specific scalar fields.
 *
 * On the 8.6.214 source a document with `class: "bogus"` (or a typo such as `class: "boundry"`) imported silently as an
 * episode: importMarkdown passed the unknown string to Store.write, whose own lenient rule stores anything that is not
 * 'boundary' / 'procedure' as an episode — the boundary's when_condition / strength / exceptions were dropped with no
 * error. Present scalar fields of the wrong type were silently dropped the same way (`goal: 12345` imported with goal
 * null, `when_condition: 5` with no condition, `attempt: 7` with attempt null, `verify_cmd: true` with null, and
 * `strength: 5` or `strength: "medium"` became `hard`). A previous round (8.6.214 / round 267) made present list
 * fields refuse the whole file; this applies that rule to the class and the scalar text fields.
 */

function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r268-import-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.214' });
  t.after(() => {
    try { store.close(); } catch { /* already closed */ }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home, scopes: resolveScopes({ sessionId: 'r268-import', cwd: home }) };
}

function writeDoc(dir, name, fields) {
  const lines = ['---', 'format: 2', ...fields.map(([key, value]) => `${key}: ${value}`), '---', '', `${name} body`, ''];
  writeFileSync(join(dir, name), lines.join('\n'), 'utf8');
}

const baseFields = (scopes, title, cls) => [
  ['id', JSON.stringify(`m_r268${title.replace(/\W+/g, '').slice(0, 18)}`)],
  ['revision', '1'],
  ['scope', '"workspace"'],
  ['scope_key', JSON.stringify(scopes.workspace)],
  ['title', JSON.stringify(title)],
  ['status', '"active"'],
  ...(cls === undefined ? [] : [['class', cls]]),
  ['trust_source', '"user"'],
];

test('import refuses an unknown or non-string class instead of importing it as an episode, and keeps missing/null class as the legacy episode default', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r268-class');
  mkdirSync(dir, { recursive: true });
  writeDoc(dir, 'unknown-class.md', [
    ...baseFields(scopes, 'r268 unknown class', '"bogus"'),
    ['when_condition', '"must keep r268 boundary intact"'],
    ['strength', '"soft"'],
    ['exceptions', '["one"]'],
  ]);
  writeDoc(dir, 'typo-class.md', [
    ...baseFields(scopes, 'r268 typo class', '"boundry"'),
    ['when_condition', '"must keep r268 boundary intact"'],
    ['strength', '"soft"'],
    ['exceptions', '["one"]'],
  ]);
  writeDoc(dir, 'number-class.md', [...baseFields(scopes, 'r268 numeric class', '7')]);
  writeDoc(dir, 'null-class.md', [...baseFields(scopes, 'r268 null class', 'null')]);
  writeDoc(dir, 'no-class.md', [...baseFields(scopes, 'r268 no class', undefined)]);
  writeDoc(dir, 'valid-boundary.md', [
    ...baseFields(scopes, 'r268 valid boundary class', '"boundary"'),
    ['when_condition', '"must keep r268 boundary intact"'],
    ['strength', '"soft"'],
    ['exceptions', '["one"]'],
  ]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'the valid boundary and the two class-less legacy documents import');
  assert.equal(result.skipped, 3, 'the unknown / typo / non-string class documents are skipped');
  assert.equal(result.errors.length, 3);
  for (const entry of result.errors) assert.equal(entry.error, 'class must be episode, boundary or procedure');

  const byTitle = Object.fromEntries(
    store.db.prepare("SELECT title, class, when_condition, strength, exceptions FROM memory WHERE trust_source = 'import' ORDER BY title").all().map((row) => [row.title, row]),
  );
  assert.deepEqual(Object.keys(byTitle).sort(), ['r268 no class', 'r268 null class', 'r268 valid boundary class']);
  assert.equal(byTitle['r268 no class'].class, 'episode', 'a document without a class keeps the legacy episode default');
  assert.equal(byTitle['r268 null class'].class, 'episode', 'an explicit null class is treated like an absent one');
  assert.equal(byTitle['r268 valid boundary class'].class, 'boundary');
  assert.equal(byTitle['r268 valid boundary class'].when_condition, 'must keep r268 boundary intact');
  assert.equal(byTitle['r268 valid boundary class'].strength, 'soft');
  assert.deepEqual(JSON.parse(byTitle['r268 valid boundary class'].exceptions), ['one']);
});

test('import refuses present non-string class-specific text fields instead of dropping them, and keeps valid and legacy documents', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r268-scalars');
  mkdirSync(dir, { recursive: true });
  const proc = (name, fields) => writeDoc(dir, name, [...baseFields(scopes, name, '"procedure"'), ...fields]);
  const ep = (name, fields) => writeDoc(dir, name, [...baseFields(scopes, name, '"episode"'), ...fields]);
  const bnd = (name, fields) => writeDoc(dir, name, [...baseFields(scopes, name, '"boundary"'), ...fields]);
  proc('bad-goal.md', [['goal', '12345'], ['outcome_key', '"r268 outcome"'], ['verify_cmd', '"echo r268"'], ['steps', '["one"]']]);
  proc('bad-outcome-key.md', [['goal', '"r268 goal"'], ['outcome_key', '["x"]'], ['verify_cmd', '"echo r268"'], ['steps', '["one"]']]);
  proc('bad-verify-cmd.md', [['goal', '"r268 goal"'], ['outcome_key', '"r268 outcome"'], ['verify_cmd', 'true'], ['steps', '["one"]']]);
  ep('bad-attempt.md', [['attempt', '7'], ['outcome', '"r268 outcome"'], ['next', '"r268 next"']]);
  ep('bad-outcome.md', [['attempt', '"r268 attempt"'], ['outcome', '{"a":1}'], ['next', '"r268 next"']]);
  ep('bad-next.md', [['attempt', '"r268 attempt"'], ['outcome', '"r268 outcome"'], ['next', 'false']]);
  bnd('bad-when.md', [['when_condition', '5'], ['strength', '"hard"'], ['exceptions', '[]']]);
  bnd('bad-when-array.md', [['when_condition', '[1,2]'], ['strength', '"hard"'], ['exceptions', '[]']]);
  proc('valid-procedure.md', [['goal', '"r268 goal"'], ['outcome_key', '"r268 outcome"'], ['verify_cmd', '"echo r268"'], ['steps', '["one"]']]);
  ep('valid-episode.md', [['attempt', '"r268 attempt"'], ['outcome', '"r268 outcome"'], ['next', '"r268 next"']]);
  ep('legacy-episode.md', []);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 3, 'only the two valid and the legacy document import');
  assert.equal(result.skipped, 8, 'the eight wrong-type documents are skipped, not imported with the field dropped');
  const messages = result.errors.map((entry) => entry.error);
  assert.deepEqual(messages.sort(), [
    'attempt must be a string',
    'goal must be a string',
    'next must be a string',
    'outcome must be a string',
    'outcome_key must be a string',
    'verify_cmd must be a string',
    'when_condition must be a string',
    'when_condition must be a string',
  ]);

  const procRow = store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = 'valid-procedure.md'").get();
  const procEntry = store.get(procRow.id).entry;
  assert.equal(procEntry.goal, 'r268 goal');
  assert.equal(procEntry.outcomeKey, 'r268 outcome');
  assert.equal(procEntry.verifyCmd, 'echo r268');
  assert.deepEqual(procEntry.steps, ['one']);
  const epRow = store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = 'valid-episode.md'").get();
  const epEntry = store.get(epRow.id).entry;
  assert.equal(epEntry.attempt, 'r268 attempt');
  assert.equal(epEntry.outcome, 'r268 outcome');
  assert.equal(epEntry.next, 'r268 next');
  const legacyRow = store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = 'legacy-episode.md'").get();
  const legacyEntry = store.get(legacyRow.id).entry;
  assert.equal(legacyEntry.attempt, null, 'a document without attempt still imports with null');
  assert.equal(legacyEntry.outcome, null);
  assert.equal(legacyEntry.next, null);
});

test('import refuses an unknown boundary strength instead of silently importing it as hard, and keeps soft, advisory and the missing default', (t) => {
  const { store, paths, scopes } = freshStore(t);
  const dir = join(paths.root, 'manual-r268-strength');
  mkdirSync(dir, { recursive: true });
  const bnd = (name, fields) => writeDoc(dir, name, [...baseFields(scopes, name, '"boundary"'), ['when_condition', '"must keep r268 boundary intact"'], ['exceptions', '["one"]'], ...fields]);
  bnd('bad-word.md', [['strength', '"medium"']]);
  bnd('bad-number.md', [['strength', '5']]);
  bnd('soft.md', [['strength', '"soft"']]);
  bnd('advisory.md', [['strength', '"advisory"']]);
  bnd('legacy.md', []);
  bnd('null-strength.md', [['strength', 'null']]);

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 4, 'soft, advisory, the missing default and null import');
  assert.equal(result.skipped, 2, 'the unknown word and the numeric strength are skipped');
  assert.equal(result.errors.length, 2);
  for (const entry of result.errors) assert.equal(entry.error, 'strength must be hard, soft or advisory');

  const strengthOf = (name) => store.get(store.db.prepare("SELECT id FROM memory WHERE trust_source = 'import' AND title = ?").get(name).id).entry.strength;
  assert.equal(strengthOf('soft.md'), 'soft');
  assert.equal(strengthOf('advisory.md'), 'advisory');
  assert.equal(strengthOf('legacy.md'), 'hard', 'a boundary document without strength keeps the hard default');
  assert.equal(strengthOf('null-strength.md'), 'hard', 'an explicit null strength is treated like an absent one');
});

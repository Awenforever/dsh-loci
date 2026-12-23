import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { exportMarkdown } from '../../src/host/store/export.js';

/**
 * Round 96 (8.6.54) — reviewer-r93 NOTEs N1 and N5.
 *  N1: stale pruning must not be bounded by the import walker's 1000-file / depth-4 cap; a stale generated document
 *      in a later directory must still be removed after an earlier directory held more than 1000 files.
 *  N5: an update with explicit evidence {} or null stores {} like an omitted substantive evidence; real evidence
 *      (quote / ref / note / redacted) inherited or supplied is kept; an empty quote alone normalizes to {}.
 */
test('R96/N1: stale pruning has no 1000-file cap — a late generated document is pruned after an earlier directory held more than 1000 files', (t) => {
  const { store, paths } = openTestStore(t);
  const scopeNames = ['global', 'project', 'session', 'workspace'];
  for (const scope of scopeNames) mkdirSync(join(paths.markdown, scope, 'episode'), { recursive: true });
  // Put the many files in the directory the filesystem lists first, so a capped walker always exhausts its budget
  // before reaching the late directory (whatever the platform's readdir order is).
  const order = readdirSync(paths.markdown).filter((name) => scopeNames.includes(name));
  assert.ok(order.length >= 2, 'scope directories are visible');
  const firstScope = order[0];
  const lateScope = order[1];
  assert.notEqual(firstScope, lateScope);
  const doc = (scope, id, n) =>
    ['---', 'format: 1', `id: "${id}"`, 'class: "episode"', `scope: "${scope}"`, `title: "R96 stale ${scope} ${n}"`, 'status: "active"', '---', '', `stale body ${n}`, ''].join('\n');
  const many = 1005;
  for (let i = 0; i < many; i += 1) {
    const id = `m_r96${String(i).padStart(4, '0')}0001`;
    writeFileSync(join(paths.markdown, firstScope, 'episode', `${id}.md`), doc(firstScope, id, String(i)), 'utf8');
  }
  const lateId = 'm_r96latestale000001';
  const lateFile = join(paths.markdown, lateScope, 'episode', `${lateId}.md`);
  writeFileSync(lateFile, doc(lateScope, lateId, 'late'), 'utf8');
  // A user file in the same late directory must survive the targeted generated-directory scan.
  const foreignFile = join(paths.markdown, lateScope, 'episode', 'my-user-note.md');
  writeFileSync(foreignFile, ['---', 'id: "my-user-note"', 'format: 1', 'title: "my own note"', '---', '', 'keep me', ''].join('\n'), 'utf8');

  const result = exportMarkdown(store, paths);
  assert.equal(result.staleRemoved, many + 1, 'every stale generated document is removed, including the one in the later directory');
  assert.equal(existsSync(lateFile), false, 'the late stale document beyond the first 1000 files is pruned');
  assert.equal(existsSync(foreignFile), true, 'a foreign lookalike in the same directory is not touched');
  assert.equal(readdirSync(join(paths.markdown, firstScope, 'episode')).length, 0, 'the whole earlier directory is pruned');
  assert.equal(readdirSync(join(paths.markdown, lateScope, 'episode')).length, 1, 'only the foreign note remains');
});

test('R96/N5: explicit evidence {} or null on update stores {} like an omitted substantive evidence; real inherited or supplied evidence is kept', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const base = store.write({ ...fields, class: 'episode', title: 'R96 evidence shape base', body: 'R96 base body', evidence: { quote: 'a real quote', ref: 'docs/r96.md:1' } }).entry;

  const inherited = store.update(base.id, { title: 'R96 inherited evidence kept' }).entry;
  assert.equal(inherited.evidence.quote, 'a real quote', 'a title-only update inherits real evidence');
  assert.equal(inherited.evidence.ref, 'docs/r96.md:1');

  const clearedObject = store.update(base.id, { title: 'R96 explicit empty object', evidence: {} }).entry;
  assert.deepEqual(clearedObject.evidence, {}, 'explicit evidence {} stores {} (not {quote:""})');
  const clearedNull = store.update(base.id, { title: 'R96 explicit null', evidence: null }).entry;
  assert.deepEqual(clearedNull.evidence, {}, 'explicit evidence null stores {}');
  const clearedWhitespaceQuote = store.update(base.id, { title: 'R96 empty quote', evidence: { quote: '   ' } }).entry;
  assert.deepEqual(clearedWhitespaceQuote.evidence, {}, 'an empty/whitespace quote alone normalizes to {}');
  const rawObject = store.db.prepare('SELECT evidence FROM memory WHERE id = ? AND revision = ?').get(base.id, clearedObject.revision);
  assert.equal(rawObject.evidence, '{}', 'the raw evidence column is {}');

  const substantiveOmitted = store.update(base.id, { body: 'R96 substantive body without evidence' }).entry;
  assert.deepEqual(substantiveOmitted.evidence, {}, 'omitted evidence on a substantive edit still stores {}');

  const withNote = store.update(base.id, { title: 'R96 explicit note', evidence: { note: 'kept note' } }).entry;
  assert.deepEqual(withNote.evidence, { quote: '', note: 'kept note' }, 'non-empty evidence fields are kept');
  const withRedacted = store.update(base.id, { title: 'R96 explicit redacted', evidence: { redacted: ['openai-key'] } }).entry;
  assert.ok(withRedacted.evidence.redacted.includes('openai-key'), 'redacted metadata is kept');
  assert.equal(withRedacted.evidence.quote, '');

  const bare = store.write({ ...fields, class: 'episode', title: 'R96 bare write', body: 'R96 bare body' }).entry;
  const bareRenamed = store.update(bare.id, { title: 'R96 bare renamed' }).entry;
  assert.deepEqual(bareRenamed.evidence, {}, 'a title-only update with empty inherited support stores {}');
});

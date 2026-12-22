import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';
import { SINGLE_LINE_EXCEPTIONS_MESSAGE } from '../../src/host/store/boundary-exceptions.js';

/**
 * Round 85 (8.6.43) — fixes for the independent review reviewer-r85 (delta 8.6.41/8.6.42).
 *
 * F3: split/synthesize pre-validation used to stop at the algebra's own rules; Store.write's preparation (cleanText
 * stripping control characters, secretPolicy "reject") could still refuse a later child AFTER an earlier child had
 * been written and audited. validateChild now runs prepareForStorage itself.
 * F4/F5 (NOTEs): direct Store.update/merge passed non-array exceptions through raw and the predicate checked
 * String(item) while storage used JSON.stringify(item) (a toJSON() object could smuggle a line break); Store.write's
 * dedupe shortcut returned before the gate. Exceptions are now stored as an array of strings (non-array → [], items
 * via String) and write() checks the list before the dedupe shortcut.
 */
const MESSAGE = SINGLE_LINE_EXCEPTIONS_MESSAGE;
const isMessage = (error) => error.message === MESSAGE;

function boundary(store, scopes, overrides = {}) {
  return store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    title: overrides.title ?? 'never delete production data',
    body: overrides.body ?? 'Ask the operator and verify the backup before any production deletion.',
    whenCondition: overrides.constraint ?? 'must not delete production data without operator approval',
    strength: overrides.strength ?? 'hard',
    exceptions: overrides.exceptions ?? [],
    evidence: { quote: 'operator observed a near miss' },
    trustSource: 'tool',
    status: 'active',
  }).entry;
}

function auditLines(root) {
  const file = join(root, 'audit.jsonl');
  if (!existsSync(file)) return 0;
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
}

function rowsWithTitle(store, title) {
  return store.db.prepare('SELECT id, revision, status FROM memory WHERE title = ?').all(title);
}

test('F3: split/synthesize run Store.write preparation first — a control-character-only title or a rejected secret in a later child writes and audits nothing', (t) => {
  // Default policy (redact): cleanText strips \u0001\u0002, so Store.write would refuse the emptied title.
  const a = openTestStore(t);
  const parent = boundary(a.store, a.scopes, { title: 'preparation parent' });
  const src1 = boundary(a.store, a.scopes, { title: 'preparation source one' });
  const src2 = boundary(a.store, a.scopes, { title: 'preparation source two' });
  const beforeA = auditLines(a.root);
  assert.throws(
    () =>
      applyBoundaryOperation(a.store, 'split', {
        id: parent.id,
        children: [
          { title: 'valid first preparation child', body: 'first body', constraint: 'must keep one', strength: 'hard' },
          { title: '\u0001\u0002', body: 'second body', constraint: 'must keep two' },
        ],
        reason: 'control-character title in second child',
      }),
    (error) => error.code === 'MEMORY_REJECTED' && error.message === 'memory title must not be empty',
  );
  assert.equal(rowsWithTitle(a.store, 'valid first preparation child').length, 0, 'the valid first child was never written');
  assert.equal(a.store.get(parent.id).entry.revision, 1);
  assert.equal(a.store.get(parent.id).entry.archivedAt ?? null, null);
  assert.equal(auditLines(a.root), beforeA, 'no audit line: the refusal happened before the first write');
  assert.throws(
    () =>
      applyBoundaryOperation(a.store, 'synthesize', {
        sourceIds: [src1.id, src2.id],
        boundary: { title: '\u0001', body: 'combined body', constraint: 'must keep both' },
        reason: 'control-character title in synthesized boundary',
      }),
    (error) => error.code === 'MEMORY_REJECTED' && error.message === 'memory title must not be empty',
  );
  assert.equal(rowsWithTitle(a.store, '\u0001').length, 0);
  assert.equal(a.store.get(src1.id).entry.archivedAt ?? null, null);
  assert.equal(a.store.get(src2.id).entry.archivedAt ?? null, null);
  assert.equal(auditLines(a.root), beforeA);

  // secretPolicy "reject": a high-confidence secret in the second child's body used to surface only inside Store.write.
  const b = openTestStore(t, { secretPolicy: 'reject' });
  const p2 = boundary(b.store, b.scopes, { title: 'secret policy parent' });
  const beforeB = auditLines(b.root);
  const token = 'sk-ant-' + 'A'.repeat(40);
  assert.throws(
    () =>
      applyBoundaryOperation(b.store, 'split', {
        id: p2.id,
        children: [
          { title: 'valid first secret child', body: 'clean first body', constraint: 'must keep one', strength: 'hard' },
          { title: 'second secret child', body: `token ${token}`, constraint: 'must keep two' },
        ],
        reason: 'secret in second child under reject policy',
      }),
    /memory contains a high-confidence secret \(.*\) and secretPolicy is "reject"/,
  );
  assert.equal(rowsWithTitle(b.store, 'valid first secret child').length, 0, 'the valid first child was never written');
  assert.equal(b.store.get(p2.id).entry.revision, 1);
  assert.equal(b.store.get(p2.id).entry.archivedAt ?? null, null);
  assert.equal(auditLines(b.root), beforeB, 'no audit line for the refused secret child');
  // The same split under the default (redact) policy still works: the preparation is the Store's own, not a new veto.
  const c = openTestStore(t);
  const p3 = boundary(c.store, c.scopes, { title: 'redact policy parent' });
  const split = applyBoundaryOperation(c.store, 'split', {
    id: p3.id,
    children: [
      { title: 'redact child one', body: 'clean body one', constraint: 'must keep one', strength: 'hard' },
      { title: 'redact child two', body: `token ${token}`, constraint: 'must keep two' },
    ],
    reason: 'secret under default redact policy',
  });
  assert.equal(split.created.length, 2);
  const redactedChild = c.store.get(split.created[1]).entry;
  const cleanChild = c.store.get(split.created[0]).entry;
  assert.ok(redactedChild.body.includes('[REDACTED'), 'default policy redacts the secret and keeps the child');
  // R87-F1 (8.6.45): the pre-write preparation is only a check. Store.write performs the authoritative preparation and
  // records the redaction; returning prepared values from validateChild used to make it see nothing to redact.
  assert.ok(redactedChild.flags.includes('secret-redacted'), 'the redacted split child still carries the secret-redacted flag');
  assert.equal(cleanChild.flags.includes('secret-redacted'), false, 'the clean sibling is not flagged');
  const writeRecords = readFileSync(join(c.root, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.event === 'write');
  const auditOf = (id) => writeRecords.filter((line) => line.id === id);
  assert.equal(auditOf(split.created[1]).length, 1);
  assert.ok(auditOf(split.created[1])[0].redactions >= 1, 'the audit line records the redaction that happened');
  assert.ok(auditOf(split.created[1])[0].flags.includes('secret-redacted'));
  assert.equal(auditOf(split.created[0])[0].redactions, 0, 'the clean child records no redaction');
  // synthesize takes the same validateChild -> writeChild path; its child must keep the flag and audit count too.
  const d = openTestStore(t);
  const s1 = boundary(d.store, d.scopes, { title: 'redact synthesize source one' });
  const s2 = boundary(d.store, d.scopes, { title: 'redact synthesize source two' });
  const synth = applyBoundaryOperation(d.store, 'synthesize', {
    sourceIds: [s1.id, s2.id],
    boundary: { title: 'redact synthesized child', body: `token ${token}`, constraint: 'must keep synthesized', strength: 'hard' },
    reason: 'secret under default redact policy in synthesize',
  });
  const synthesized = d.store.get(synth.id).entry;
  assert.ok(synthesized.body.includes('[REDACTED'), 'the synthesized child keeps the redacted body');
  assert.ok(synthesized.flags.includes('secret-redacted'), 'the synthesized child carries the secret-redacted flag');
  const synthAudit = readFileSync(join(d.root, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line)).filter((line) => line.event === 'write' && line.id === synth.id);
  assert.equal(synthAudit.length, 1);
  assert.ok(synthAudit[0].redactions >= 1, 'the synthesized write audits its redaction count');
});

test('F4/F5: exceptions are stored as an array of strings, and write() checks the list before its dedupe shortcut', (t) => {
  const { store, scopes, root } = openTestStore(t);
  const b = boundary(store, scopes, { title: 'storage rule boundary', exceptions: ['clean'] });
  const audits = auditLines(root);
  // F5: identical content in the same scope + an invalid list. Before 8.6.43 the dedupe shortcut returned the existing
  // row without ever running the predicate.
  assert.throws(() => boundary(store, scopes, { title: 'storage rule boundary', exceptions: ['bad\nline'] }), isMessage);
  assert.equal(store.get(b.id).entry.revision, 1);
  assert.deepEqual(store.get(b.id).entry.exceptions, ['clean'], 'the existing row is untouched');
  assert.equal(auditLines(root), audits, 'nothing was written or audited by the refused dedupe');
  // A valid duplicate still deduplicates as before.
  const dup = store.write({ ...workspaceFields(scopes), class: 'boundary', title: 'storage rule boundary', body: b.body, whenCondition: 'must not delete production data without operator approval', strength: 'hard', exceptions: ['another fine line'], evidence: { quote: 'operator observed a near miss' }, trustSource: 'tool', status: 'active' });
  assert.equal(dup.deduplicated, true);
  assert.equal(dup.created, false);
  assert.equal(dup.entry.id, b.id);
  assert.deepEqual(store.get(b.id).entry.exceptions, ['clean']);

  const raw = (id, rev) => store.db.prepare('SELECT exceptions FROM memory WHERE id = ? AND revision = ?').get(id, rev).exceptions;
  // F4: a non-array patched through update is coerced like write()/writeMany() (→ []), not stored as a raw JSON string.
  const u1 = store.update(b.id, { exceptions: 'line1\nline2' });
  assert.equal(u1.entry.revision, 2);
  assert.deepEqual(store.get(b.id).entry.exceptions, []);
  assert.equal(raw(b.id, 2), '[]', 'the column holds an empty JSON array, never the raw string');
  // An object whose String() is clean but whose toJSON() emits a line break is stored by its String() form (the
  // predicate and the serialiser now see the same array of strings).
  const smuggler = { toString: () => 'safe', toJSON: () => 'a\nb' };
  const u2 = store.update(b.id, { exceptions: [smuggler] });
  assert.equal(u2.entry.revision, 3);
  assert.deepEqual(store.get(b.id).entry.exceptions, ['safe'], 'stored as String(item) — the same value the predicate inspected');
  assert.equal(raw(b.id, 3), '["safe"]');
  assert.equal(raw(b.id, 3).includes('\n'), false, 'no line break reached the stored column');
  assert.equal(raw(b.id, 3).includes('a\\nb'), false, 'the toJSON payload was not used');
  // A normal single-line array still works and is stored as given.
  const u3 = store.update(b.id, { exceptions: ['one', 'two'] });
  assert.deepEqual(u3.entry.exceptions, ['one', 'two']);
  assert.equal(raw(b.id, 4), '["one","two"]');
  // merge hands its exceptions (patch or inherited) through update: a non-array patch is coerced the same way.
  const target = boundary(store, scopes, { title: 'merge target storage', exceptions: ['t'] });
  const source = boundary(store, scopes, { title: 'merge source storage', exceptions: ['s'] });
  const merged = store.merge({ targetId: target.id, sourceIds: [source.id], exceptions: 'merged\nline', reason: 'non-array merge probe' });
  assert.equal(merged.entry.revision, 2);
  assert.deepEqual(store.get(target.id).entry.exceptions, []);
  assert.equal(raw(target.id, 2), '[]');
  assert.equal(store.get(source.id).entry.status, 'superseded');
});

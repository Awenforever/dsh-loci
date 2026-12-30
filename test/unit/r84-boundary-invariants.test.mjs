import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';
import { SINGLE_LINE_EXCEPTIONS_MESSAGE } from '../../src/host/store/boundary-exceptions.js';

/**
 * Round 84 (8.6.42) — reviewer-r81 N6: the single-line exceptions rule becomes total for boundary revisions.
 *
 * 8.6.36 put the rule in the boundary algebra's normalizer (lists callers pass). N6 noted it was narrower than "no
 * multiline rows can be stored": direct Store.write/update (and the bulk path) still accepted line breaks, and
 * relax/tighten with only a strength, resolve without an exceptions patch, or merge inheriting a legacy list passed
 * a multi-line list through untouched. 8.6.42 guards Store.#insertRevision (the one gate every revision passes) with
 * the same message, and split/synthesize validate every child before the first write. These tests pin both the
 * refusals and the repair path (explicit single-line exceptions), plus the rollback behaviour after a write.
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

/** Simulate a boundary row written before 8.6.42, bypassing every Store gate on purpose (raw SQL, like old data). */
function makeLegacy(store, id, exceptions) {
  store.db.prepare('UPDATE memory SET exceptions = ? WHERE id = ?').run(JSON.stringify(exceptions), id);
}

function auditLines(root) {
  const file = join(root, 'audit.jsonl');
  if (!existsSync(file)) return 0;
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).length;
}

function boundaryTitle(store, scopes, title) {
  return store.list({ scopeKeys: [scopes.workspace], statuses: ['active'], kinds: ['boundary'] }).items.some((item) => item.title === title);
}

test('Store.write refuses a boundary whose exceptions contain CR or LF, writes nothing and emits no audit line', (t) => {
  const { store, scopes, root } = openTestStore(t);
  assert.equal(MESSAGE, 'exceptions must be single-line strings; pass one exception per array item');
  const audits = auditLines(root);
  for (const bad of ['line1\nline2', 'line1\r\nline2', 'line1\rline2', 'trailing\n', '\nleading']) {
    assert.throws(() => boundary(store, scopes, { title: 'bad boundary', exceptions: ['fine', bad] }), isMessage, `write with ${JSON.stringify(bad)} must be refused`);
  }
  assert.equal(boundaryTitle(store, scopes, 'bad boundary'), false, 'no refused boundary exists');
  assert.equal(auditLines(root), audits, 'no audit line was written for any refused boundary');
  // Single-line lists are stored as given (the Store gate checks line breaks only; the algebra normalizer trims).
  const good = boundary(store, scopes, { title: 'single line ok', exceptions: [' one line ', 'two'] });
  assert.deepEqual(good.exceptions, [' one line ', 'two']);
  // Only boundaries are checked: other classes do not use exceptions.
  const episode = store.write({ ...workspaceFields(scopes), class: 'episode', title: 'episode with an unused exceptions field', body: 'episodes have no carve-outs', exceptions: ['not\na boundary'], trustSource: 'tool', status: 'active' }).entry;
  assert.equal(episode.class, 'episode');
});

test('Store.update refuses to introduce or carry multi-line boundary exceptions; an explicit single-line list repairs the row', (t) => {
  const { store, scopes, root } = openTestStore(t);
  const b = boundary(store, scopes, { title: 'updatable boundary', exceptions: ['one', 'two'] });
  assert.throws(() => store.update(b.id, { exceptions: ['one\ntwo'] }), isMessage);
  assert.equal(store.get(b.id).entry.revision, 1, 'a refused update wrote no revision');
  // A row written before 8.6.42, bypassing the Store on purpose.
  makeLegacy(store, b.id, ['legacy line\nsecond line', 'keep']);
  assert.deepEqual(store.get(b.id).entry.exceptions, ['legacy line\nsecond line', 'keep']);
  const audits = auditLines(root);
  assert.throws(() => store.update(b.id, { tags: ['reorganised'] }), isMessage, 'an update that does not mention exceptions still cannot carry the legacy list into a new revision');
  const after = store.get(b.id).entry;
  assert.equal(after.revision, 1);
  assert.deepEqual(after.tags ?? [], [], 'the refused update rolled back completely');
  assert.equal(auditLines(root), audits, 'a refused update emits no audit line');
  // archive / restore do not write a revision: a legacy row can still be set aside and brought back unchanged.
  store.archive(b.id, true, { actor: 'tool', reason: 'set aside for now' });
  assert.ok(store.get(b.id).entry.archivedAt !== null && store.get(b.id).entry.archivedAt !== undefined);
  store.archive(b.id, false, { actor: 'tool', reason: 'bring it back' });
  assert.equal(store.get(b.id).entry.archivedAt ?? null, null);
  assert.deepEqual(store.get(b.id).entry.exceptions, ['legacy line\nsecond line', 'keep']);
  // An explicit single-line list is the repair path.
  const fixed = store.update(b.id, { exceptions: ['legacy line fixed', 'keep'] });
  assert.equal(fixed.entry.revision, 2);
  assert.deepEqual(fixed.entry.exceptions, ['legacy line fixed', 'keep']);
});

test('boundary algebra refuses every carried legacy multi-line list (no write, no audit) and repairs through an explicit single-line list', (t) => {
  const { store, scopes, root } = openTestStore(t);
  const legacy = boundary(store, scopes, { title: 'legacy rule', exceptions: ['placeholder'] });
  makeLegacy(store, legacy.id, ['legacy line\nsecond line', 'keep']);
  // r260 (8.6.207): the detector flags the phrase "clean rule" as instruction-like (a false positive of the sealed
  // detector), and boundary algebra now refuses a withheld boundary until a person releases it. This fixture is about
  // legacy multi-line exceptions, so it uses a neutral title that stays outside the quarantine gate.
  const clean = boundary(store, scopes, { title: 'ordinary rule', exceptions: ['clean exception'] });
  const loser = boundary(store, scopes, { title: 'loser rule', exceptions: [] });
  const source = boundary(store, scopes, { title: 'legacy source rule', exceptions: ['source placeholder'] });
  makeLegacy(store, source.id, ['source\nlegacy']);
  const winner2 = boundary(store, scopes, { title: 'legacy winner two', exceptions: ['placeholder two'] });
  makeLegacy(store, winner2.id, ['legacy winner\nsecond line']);
  const loser2 = boundary(store, scopes, { title: 'loser two', exceptions: [] });
  const audits = auditLines(root);
  // relax / tighten with only a strength (or a removal that leaves the legacy line behind)
  assert.throws(() => applyBoundaryOperation(store, 'relax', { id: legacy.id, strength: 'soft', reason: 'strength only' }), isMessage);
  assert.throws(() => applyBoundaryOperation(store, 'tighten', { id: legacy.id, removeExceptions: ['keep'], reason: 'remove one line, legacy line remains' }), isMessage);
  // resolve with a title patch but no exceptions patch would carry the legacy list into the winner's new revision
  assert.throws(() => applyBoundaryOperation(store, 'resolve', { winnerId: legacy.id, loserIds: [loser.id], title: 'legacy rule retitled', reason: 'retitle only' }), isMessage);
  // merge: a legacy target inherited into the survivor, and a legacy source inherited into a clean target
  assert.throws(() => applyBoundaryOperation(store, 'merge', { targetId: legacy.id, sourceIds: [clean.id], reason: 'merge into a legacy target' }), isMessage);
  assert.throws(() => applyBoundaryOperation(store, 'merge', { targetId: clean.id, sourceIds: [source.id], reason: 'merge a legacy source' }), isMessage);
  assert.equal(auditLines(root), audits, 'no refused operation wrote an audit line');
  for (const entry of [legacy, clean, loser, source, winner2, loser2]) {
    const now = store.get(entry.id).entry;
    assert.equal(now.revision, 1, `${entry.title} stays at revision 1`);
    assert.equal(now.archivedAt ?? null, null, `${entry.title} stays unarchived`);
  }
  assert.equal(store.get(clean.id).entry.status, 'active');
  assert.equal(store.get(source.id).entry.status, 'active');
  assert.equal(store.get(loser.id).entry.status, 'active');
  assert.deepEqual(store.get(clean.id).entry.exceptions, ['clean exception']);
  assert.deepEqual(store.get(loser.id).entry.exceptions, []);
  // Repair path 1: relax with an explicit single-line list replaces the legacy list and changes strength.
  const relaxed = applyBoundaryOperation(store, 'relax', { id: legacy.id, strength: 'soft', exceptions: ['legacy line fixed', 'keep'], reason: 'repair and soften' });
  assert.equal(relaxed.entry.revision, 2);
  assert.equal(relaxed.entry.strength, 'soft');
  assert.deepEqual(relaxed.entry.exceptions, ['legacy line fixed', 'keep']);
  // Repair path 2: merge with an explicit exceptions patch replaces the inherited legacy list.
  const merged = applyBoundaryOperation(store, 'merge', { targetId: clean.id, sourceIds: [source.id], exceptions: ['merged clean'], reason: 'repair via merge patch' });
  assert.equal(merged.entry.revision, 2);
  assert.deepEqual(merged.entry.exceptions, ['merged clean']);
  assert.equal(store.get(source.id).entry.status, 'superseded');
  assert.deepEqual(store.get(source.id).entry.exceptions, ['source\nlegacy'], 'the superseded source row keeps the text it was written with');
  // Repair path 3: merge into a legacy target with an explicit exceptions patch.
  const mergedInto = applyBoundaryOperation(store, 'merge', { targetId: winner2.id, sourceIds: [loser2.id], exceptions: ['clean target'], reason: 'repair a legacy target' });
  assert.deepEqual(mergedInto.entry.exceptions, ['clean target']);
  assert.equal(mergedInto.entry.revision, 2);
  assert.equal(store.get(loser2.id).entry.status, 'superseded');
  // Repair path 4: resolve with an explicit exceptions patch on a legacy winner also archives the loser.
  const winner3 = boundary(store, scopes, { title: 'legacy winner three', exceptions: ['placeholder three'] });
  makeLegacy(store, winner3.id, ['legacy three\nsecond line']);
  const loser3 = boundary(store, scopes, { title: 'loser three', exceptions: [] });
  const resolved = applyBoundaryOperation(store, 'resolve', { winnerId: winner3.id, loserIds: [loser3.id], exceptions: ['resolved clean'], reason: 'repair via resolve patch' });
  assert.equal(resolved.entry.revision, 2);
  assert.deepEqual(resolved.entry.exceptions, ['resolved clean']);
  assert.ok(store.get(loser3.id).entry.archivedAt !== null && store.get(loser3.id).entry.archivedAt !== undefined, 'the loser gets archived once the repair succeeds');
});

test('split and synthesize validate every child before the first write; a failure after a write rolls the database back', (t) => {
  const { store, scopes, root } = openTestStore(t);
  const parent = boundary(store, scopes, { title: 'split parent', exceptions: [] });
  const s1 = boundary(store, scopes, { title: 'synth source one', exceptions: [] });
  const s2 = boundary(store, scopes, { title: 'synth source two', exceptions: [] });
  const rowsWithTitle = (title) => store.db.prepare('SELECT id, revision, status FROM memory WHERE title = ?').all(title);
  const audits = auditLines(root);
  // Child 1 is valid; child 2 carries a line break in its exceptions → the whole split is refused before any write.
  assert.throws(
    () =>
      applyBoundaryOperation(store, 'split', {
        id: parent.id,
        children: [
          { title: 'valid first child', body: 'first body', constraint: 'must not do risky thing one', strength: 'hard', exceptions: ['fine'] },
          { title: 'invalid second child', body: 'second body', constraint: 'must not do risky thing two', strength: 'hard', exceptions: ['bad\nline'] },
        ],
        reason: 'second child exceptions invalid on purpose',
      }),
    isMessage,
  );
  // Child 2 with an empty title is refused before anything is written as well.
  assert.throws(
    () =>
      applyBoundaryOperation(store, 'split', {
        id: parent.id,
        children: [
          { title: 'valid first child', body: 'first body', constraint: 'must not do risky thing one', strength: 'hard' },
          { title: '', body: 'second body', constraint: 'must not do risky thing two' },
        ],
        reason: 'second child title invalid on purpose',
      }),
    /each new boundary needs a non-empty title and body/,
  );
  // Synthesize with an invalid new boundary writes nothing either.
  assert.throws(
    () => applyBoundaryOperation(store, 'synthesize', { sourceIds: [s1.id, s2.id], boundary: { title: 'combined', body: 'combined body', constraint: 'must keep both', exceptions: ['bad\nline'] }, reason: 'synthesize with invalid exceptions' }),
    isMessage,
  );
  assert.equal(rowsWithTitle('valid first child').length, 0, 'the valid first child was never written');
  assert.equal(rowsWithTitle('invalid second child').length, 0);
  assert.equal(rowsWithTitle('combined').length, 0);
  assert.equal(rowsWithTitle('split parent').length, 1, 'no extra parent revision');
  assert.equal(store.get(parent.id).entry.revision, 1);
  assert.equal(store.get(parent.id).entry.archivedAt ?? null, null);
  assert.equal(store.get(s1.id).entry.archivedAt ?? null, null);
  assert.equal(store.get(s2.id).entry.archivedAt ?? null, null);
  assert.equal(auditLines(root), audits, 'pre-validation refusals write neither rows nor audit lines');

  // Force a failure AFTER the children were written: the enclosing transaction must roll the database back.
  const originalArchive = store.archive.bind(store);
  let archiveCalls = 0;
  store.archive = () => {
    archiveCalls += 1;
    throw new Error('injected archive failure');
  };
  try {
    assert.throws(
      () =>
        applyBoundaryOperation(store, 'split', {
          id: parent.id,
          children: [
            { title: 'rolled back child one', body: 'one body', constraint: 'must keep one', strength: 'hard', exceptions: ['one'] },
            { title: 'rolled back child two', body: 'two body', constraint: 'must keep two', strength: 'hard', exceptions: ['two'] },
          ],
          reason: 'archive fails after both children were written',
        }),
      /injected archive failure/,
    );
    assert.equal(archiveCalls, 1);
  } finally {
    store.archive = originalArchive;
  }
  assert.equal(rowsWithTitle('rolled back child one').length, 0, 'child one rows are rolled back by the enclosing transaction');
  assert.equal(rowsWithTitle('rolled back child two').length, 0, 'child two rows are rolled back by the enclosing transaction');
  assert.equal(store.get(parent.id).entry.archivedAt ?? null, null);
  assert.equal(store.get(parent.id).entry.revision, 1);
  // Documented limit: the audit file is append-only and outside the transaction; inner writes before the injected
  // failure may already have logged lines for rows the rollback removed. The database itself has no orphan.
  const afterFailure = auditLines(root);
  assert.ok(afterFailure >= audits, 'the audit file never shrinks');
  console.log('[r84 probe] audit lines before=' + audits + ' after injected post-write failure=' + afterFailure);

  // The bulk path (writeMany, used by imports and benchmarks) now carries boundary strength/exceptions and passes
  // through the same gate; an invalid row rolls the whole batch back.
  assert.throws(
    () =>
      store.writeMany(
        [
          { ...workspaceFields(scopes), class: 'boundary', title: 'bulk boundary ok sibling', body: 'bulk body', whenCondition: 'must keep bulk rule', strength: 'soft', exceptions: ['one line'], evidence: { quote: 'bulk' }, trustSource: 'import', status: 'active' },
          { ...workspaceFields(scopes), class: 'boundary', title: 'bulk boundary bad', body: 'bulk body', whenCondition: 'must keep bulk rule', strength: 'hard', exceptions: ['bulk\nline'], evidence: { quote: 'bulk' }, trustSource: 'import', status: 'active' },
        ],
        { source: 'import:test' },
      ),
    isMessage,
  );
  assert.equal(rowsWithTitle('bulk boundary bad').length, 0);
  assert.equal(rowsWithTitle('bulk boundary ok sibling').length, 0, 'writeMany is one transaction: the valid sibling is rolled back too');
  const ids = store.writeMany([{ ...workspaceFields(scopes), class: 'boundary', title: 'bulk boundary ok', body: 'bulk body', whenCondition: 'must keep bulk rule', strength: 'soft', exceptions: ['one line', 'second line'], evidence: { quote: 'bulk' }, trustSource: 'import', status: 'active' }], { source: 'import:test' });
  assert.equal(ids.length, 1);
  const bulk = store.get(ids[0]).entry;
  assert.equal(bulk.class, 'boundary');
  assert.equal(bulk.strength, 'soft');
  assert.deepEqual(bulk.exceptions, ['one line', 'second line']);
});

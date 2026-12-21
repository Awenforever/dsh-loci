import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { applyBoundaryOperation, BOUNDARY_OPERATIONS, boundaryView, STRENGTH_RANK } from '../../src/host/store/boundary-algebra.js';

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

test('boundary algebra v0 has seven explicit operations and strength ordering', () => {
  assert.deepEqual(BOUNDARY_OPERATIONS, ['synthesize', 'split', 'relax', 'tighten', 'merge', 'resolve', 'retire']);
  assert.ok(STRENGTH_RANK.hard > STRENGTH_RANK.soft && STRENGTH_RANK.soft > STRENGTH_RANK.advisory);
});

test('relax and tighten write revisions, change strength/exceptions and preserve evidence', (t) => {
  const { store, scopes } = openTestStore(t);
  const entry = boundary(store, scopes);
  const relaxed = applyBoundaryOperation(store, 'relax', { id: entry.id, strength: 'soft', addExceptions: ['read-only analysis'], reason: 'blocks legitimate work' });
  assert.equal(relaxed.entry.strength, 'soft');
  assert.deepEqual(relaxed.entry.exceptions, ['read-only analysis']);
  assert.equal(relaxed.entry.revision, 2);
  assert.equal(relaxed.entry.evidence.quote, 'operator observed a near miss');
  const tightened = applyBoundaryOperation(store, 'tighten', { id: entry.id, strength: 'hard', removeExceptions: ['read-only analysis'], reason: 'exception too broad' });
  assert.equal(tightened.entry.strength, 'hard');
  assert.deepEqual(tightened.entry.exceptions, []);
  assert.equal(tightened.entry.revision, 3);
  assert.throws(() => applyBoundaryOperation(store, 'relax', { id: entry.id, strength: 'hard', reason: 'no-op' }), /made no change/);
  assert.throws(() => applyBoundaryOperation(store, 'relax', { id: entry.id, strength: 'hard', exceptions: [], reason: 'x' }), /cannot raise strength|made no change/);
  assert.throws(() => applyBoundaryOperation(store, 'relax', { id: entry.id, reason: '' }), /reason/);
});

test('merge supersedes a redundant boundary and retire archives reversibly', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = boundary(store, scopes, { title: 'no unapproved deletion', constraint: 'must not delete production data without approval' });
  const b = boundary(store, scopes, { title: 'ask before deletion', constraint: 'must not delete production data without approval' });
  const merged = applyBoundaryOperation(store, 'merge', { targetId: a.id, sourceIds: [b.id], reason: 'same rule stated twice' });
  assert.equal(merged.entry.id, a.id);
  assert.ok(merged.archived.includes(b.id));
  assert.equal(store.get(b.id).entry.status, 'superseded');
  const c = boundary(store, scopes, { title: 'temporary rule', constraint: 'must not run load tests during release window' });
  const retired = applyBoundaryOperation(store, 'retire', { id: c.id, reason: 'release window retired' });
  assert.ok(retired.archived.includes(c.id));
  assert.notEqual(store.get(c.id).entry.archivedAt, null);
  assert.equal(boundaryView(store.get(c.id).entry).archived, true);
});

test('synthesize and split create children with lineage and archive sources, resolve picks a winner', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = boundary(store, scopes, { title: 'no shell injection', constraint: 'must not execute untrusted shell input' });
  const b = boundary(store, scopes, { title: 'quote expansion guard', constraint: 'must not expand variables in heredocs' });
  const synthesized = applyBoundaryOperation(store, 'synthesize', {
    sourceIds: [a.id, b.id],
    title: 'treat shell input as data',
    body: 'Never let external text become shell syntax; use argument arrays and quoted heredocs.',
    constraint: 'must not let untrusted text become shell syntax',
    strength: 'hard',
    reason: 'two incidents share one root cause',
  });
  assert.ok(synthesized.entry.id);
  assert.deepEqual(synthesized.entry.lineage.synthesizedFrom, [a.id, b.id]);
  assert.notEqual(store.get(a.id).entry.archivedAt, null);
  assert.notEqual(store.get(b.id).entry.archivedAt, null);

  const parent = boundary(store, scopes, { title: 'protect production writes', constraint: 'must not write production without confirmation', strength: 'hard' });
  const split = applyBoundaryOperation(store, 'split', {
    id: parent.id,
    children: [
      { title: 'writes need confirmation', body: 'Ask the operator before any production write.', constraint: 'must not write production without operator confirmation', strength: 'hard' },
      { title: 'schema changes need confirmation', body: 'Ask the operator before any production schema change.', constraint: 'must not alter production schema without operator confirmation', strength: 'hard' },
    ],
    reason: 'the parent bundled two actions',
  });
  assert.equal(split.created.length, 2);
  assert.ok(split.entries.every((entry) => entry.lineage.splitFrom === parent.id));
  assert.notEqual(store.get(parent.id).entry.archivedAt, null);

  const x = boundary(store, scopes, { title: 'keep logs 7 days', constraint: 'must keep logs for seven days' });
  const y = boundary(store, scopes, { title: 'keep logs 30 days', constraint: 'must keep logs for thirty days' });
  const resolved = applyBoundaryOperation(store, 'resolve', { winnerId: x.id, loserIds: [y.id], strength: 'soft', reason: 'legal settled on seven days' });
  assert.equal(resolved.entry.strength, 'soft');
  assert.ok(resolved.archived.includes(y.id));
  assert.notEqual(store.get(y.id).entry.archivedAt, null);
  assert.throws(() => applyBoundaryOperation(store, 'resolve', { winnerId: x.id, loserIds: [x.id], reason: 'bad' }), /winner cannot/);
});

test('boundary algebra refuses to change an archived boundary until it is restored', (t) => {
  const { store, scopes } = openTestStore(t);
  const b = boundary(store, scopes, { title: 'archived boundary guard', constraint: 'must not operate on archived boundaries' });
  store.archive(b.id, true, { actor: 'panel', reason: 'set aside by a person' });
  assert.throws(
    () => applyBoundaryOperation(store, 'relax', { id: b.id, strength: 'soft', reason: 'try to edit a retired boundary' }),
    /is archived; restore it before changing it with boundary algebra/,
  );
  assert.throws(
    () => applyBoundaryOperation(store, 'retire', { id: b.id, reason: 'already retired' }),
    /is archived; restore it before changing it with boundary algebra/,
  );
  const unchanged = store.get(b.id).entry;
  assert.equal(unchanged.revision, 1, 'the refused operations wrote no revision');
  assert.equal(unchanged.strength, 'hard');
  assert.notEqual(unchanged.archivedAt, null);
  store.archive(b.id, false, { actor: 'panel' });
  const relaxed = applyBoundaryOperation(store, 'relax', { id: b.id, strength: 'soft', reason: 'active again, weaker is fine' });
  assert.equal(relaxed.entry.strength, 'soft');
  assert.equal(relaxed.entry.revision, 2);
});

test('boundary operations refuse non-boundaries and unknown ops', (t) => {
  const { store, scopes } = openTestStore(t);
  const episode = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    title: 'an episode',
    body: 'something happened',
    attempt: 'try',
    outcome: 'ok',
    next: 'again',
    situation: 'testing',
    evidence: { quote: 'observed' },
    status: 'active',
  }).entry;
  assert.throws(() => applyBoundaryOperation(store, 'relax', { id: episode.id, reason: 'x' }), /only applies to boundaries/);
  assert.throws(() => applyBoundaryOperation(store, 'unknown', { reason: 'x' }), /unknown boundary operation/);
});

test('a multi-step operation is atomic: a later invalid child rolls back an earlier created one', (t) => {
  const { store, scopes } = openTestStore(t);
  const parent = boundary(store, scopes, { title: 'transactional parent', constraint: 'must not do two risky things' });
  const before = store.list({ scopeKeys: [scopes.workspace], statuses: ['active'], kinds: ['boundary'] }).total;
  assert.throws(
    () =>
      applyBoundaryOperation(store, 'split', {
        id: parent.id,
        children: [
          { title: 'valid first child', body: 'first body', constraint: 'must not do risky thing one', strength: 'hard' },
          { title: '', body: 'second body', constraint: 'must not do risky thing two' },
        ],
        reason: 'second child is invalid on purpose',
      }),
    /title/,
  );
  const after = store.list({ scopeKeys: [scopes.workspace], statuses: ['active'], kinds: ['boundary'] }).total;
  assert.equal(after, before, 'the valid first child must not survive a failed split');
  assert.equal(store.get(parent.id).entry.archivedAt ?? null, null, 'the parent must not be archived by a failed split');
});

test('merge validates its optional patch before writing: bad exceptions/strength/title/body are refused and nothing is superseded', (t) => {
  const { store, scopes } = openTestStore(t);
  const target = boundary(store, scopes, { title: 'no unapproved deletion', constraint: 'must not delete production data without approval' });
  const source = boundary(store, scopes, { title: 'ask before deletion', constraint: 'must not delete production data without approval' });
  const revBefore = store.get(target.id).entry.revision;
  assert.throws(() => applyBoundaryOperation(store, 'merge', { targetId: target.id, sourceIds: [source.id], exceptions: 'read-only analysis', reason: 'x' }), /exceptions must be an array of strings/);
  assert.throws(() => applyBoundaryOperation(store, 'merge', { targetId: target.id, sourceIds: [source.id], strength: 'medium', reason: 'x' }), /strength must be hard, soft or advisory/);
  assert.throws(() => applyBoundaryOperation(store, 'merge', { targetId: target.id, sourceIds: [source.id], title: '   ', reason: 'x' }), /title must not be empty/);
  assert.throws(() => applyBoundaryOperation(store, 'merge', { targetId: target.id, sourceIds: [source.id], body: '', reason: 'x' }), /body must not be empty/);
  assert.equal(store.get(source.id).entry.status, 'active', 'a refused merge must not supersede the source');
  assert.equal(store.get(target.id).entry.revision, revBefore, 'a refused merge must not write a target revision');
  // A valid patch is still applied (exceptions normalized: trimmed, de-duplicated, empties dropped).
  const merged = applyBoundaryOperation(store, 'merge', { targetId: target.id, sourceIds: [source.id], strength: 'soft', exceptions: [' read-only analysis ', 'read-only analysis', ''], reason: 'narrow the rule' });
  assert.equal(merged.entry.strength, 'soft');
  assert.deepEqual(merged.entry.exceptions, ['read-only analysis']);
  assert.equal(store.get(source.id).entry.status, 'superseded');
});

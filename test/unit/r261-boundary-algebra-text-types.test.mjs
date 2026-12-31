import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';

/**
 * Round 261 (8.6.208) — boundary algebra requires title and body to be strings.
 *
 * relax / tighten / merge / resolve coerced title and body with String(...): null became the literal title "null", a
 * number became "123", an object became "[object Object]" — and a null title/body in a resolve patch passed the
 * non-empty check, wrote a revision and archived the losers while the survivor's text did not change. split and
 * synthesize already require string children (validateChild). These tests pin the refusal (no revision, no archive,
 * no supersede, settings untouched) and the ordinary string patches.
 */

const boundaryFields = (scopes, extra = {}) => ({
  ...workspaceFields(scopes),
  class: 'boundary',
  trustSource: 'user',
  status: 'active',
  title: 'r261 boundary one',
  body: 'r261 boundary body',
  whenCondition: 'must keep r261 boundary intact',
  strength: 'hard',
  exceptions: [],
  evidence: { quote: 'q' },
  ...extra,
});

test('relax and tighten refuse non-string title/body without writing a revision', (t) => {
  const { store, scopes } = openTestStore(t);
  const entry = store.write(boundaryFields(scopes, { title: 'r261 boundary one' })).entry;
  assert.deepEqual(store.get(entry.id).entry.flags.filter((f) => f === 'instruction-like' || f === 'index-echo'), []);

  for (const [op, bad] of [
    ['relax', { title: null }],
    ['relax', { body: { x: 1 } }],
    ['tighten', { title: 123 }],
    ['tighten', { body: ['x'] }],
  ]) {
    const before = store.get(entry.id).entry;
    const strength = op === 'relax' ? 'soft' : 'hard';
    assert.throws(
      () => applyBoundaryOperation(store, op, { id: entry.id, strength, ...bad, reason: 'r261 non-string text' }),
      /title must be a string|body must be a string/,
      `${op} ${JSON.stringify(bad)} must refuse a non-string title/body`,
    );
    const after = store.get(entry.id).entry;
    assert.equal(after.revision, before.revision, `${op} must not write a revision`);
    assert.equal(after.title, before.title);
    assert.equal(after.body, before.body);
    assert.equal(after.strength, before.strength);
  }

  // Empty / whitespace-only strings keep their existing message and write nothing.
  const beforeEmpty = store.get(entry.id).entry;
  assert.throws(
    () => applyBoundaryOperation(store, 'relax', { id: entry.id, title: '   ', strength: 'soft', reason: 'r261 empty' }),
    /boundary title and body must not be empty/,
  );
  assert.equal(store.get(entry.id).entry.revision, beforeEmpty.revision);

  // Ordinary string patches still work (trimmed, strength applied).
  const relaxed = applyBoundaryOperation(store, 'relax', {
    id: entry.id,
    title: '  r261 boundary renamed  ',
    body: '  r261 renamed body  ',
    strength: 'soft',
    reason: 'r261 valid relax',
  });
  assert.equal(relaxed.entry.title, 'r261 boundary renamed');
  assert.equal(relaxed.entry.body, 'r261 renamed body');
  assert.equal(relaxed.entry.strength, 'soft');
});

test('merge and resolve refuse non-string title/body and leave target, winner and participants unchanged', (t) => {
  const { store, scopes } = openTestStore(t);
  const target = store.write(boundaryFields(scopes, { title: 'r261 boundary target' })).entry;
  const badTexts = [{ title: null }, { body: { x: 1 } }, { title: 123 }];
  const names = ['alpha', 'beta', 'gamma'];

  for (let i = 0; i < badTexts.length; i++) {
    const bad = badTexts[i];
    const source = store.write(boundaryFields(scopes, { title: `r261 boundary source ${names[i]}` })).entry;
    assert.throws(
      () => applyBoundaryOperation(store, 'merge', { targetId: target.id, sourceIds: [source.id], ...bad, reason: 'r261 merge non-string' }),
      /title must be a string|body must be a string/,
      `merge ${JSON.stringify(bad)} must refuse a non-string title/body`,
    );
    assert.equal(store.get(target.id).entry.revision, 1, 'merge must not write a revision on the target');
    assert.equal(store.get(source.id).entry.status, 'active', 'merge must not supersede the source');
    assert.equal(store.get(source.id).entry.revision, 1);

    const winner = store.write(boundaryFields(scopes, { title: `r261 boundary winner ${names[i]}`, strength: 'soft' })).entry;
    const loser = store.write(boundaryFields(scopes, { title: `r261 boundary loser ${names[i]}` })).entry;
    assert.throws(
      () => applyBoundaryOperation(store, 'resolve', { winnerId: winner.id, loserIds: [loser.id], ...bad, reason: 'r261 resolve non-string' }),
      /title must be a string|body must be a string/,
      `resolve ${JSON.stringify(bad)} must refuse a non-string title/body`,
    );
    assert.equal(store.get(winner.id).entry.revision, 1, 'resolve must not write a revision on the winner');
    assert.equal(store.get(winner.id).entry.title, `r261 boundary winner ${names[i]}`);
    assert.equal(store.get(loser.id).entry.archivedAt, null, 'resolve must not archive the loser');
  }

  // Ordinary string patches still work for merge and resolve.
  const sourceOk = store.write(boundaryFields(scopes, { title: 'r261 boundary source ok' })).entry;
  const merged = applyBoundaryOperation(store, 'merge', {
    targetId: target.id,
    sourceIds: [sourceOk.id],
    title: '  r261 boundary merged  ',
    reason: 'r261 valid merge',
  });
  assert.equal(merged.entry.title, 'r261 boundary merged');
  assert.equal(store.get(sourceOk.id).entry.status, 'superseded');

  const winnerOk = store.write(boundaryFields(scopes, { title: 'r261 boundary winner ok', strength: 'soft' })).entry;
  const loserOk = store.write(boundaryFields(scopes, { title: 'r261 boundary loser ok' })).entry;
  const resolved = applyBoundaryOperation(store, 'resolve', {
    winnerId: winnerOk.id,
    loserIds: [loserOk.id],
    title: '  r261 boundary resolved  ',
    body: '  r261 resolved body  ',
    reason: 'r261 valid resolve',
  });
  assert.equal(resolved.entry.title, 'r261 boundary resolved');
  assert.equal(resolved.entry.body, 'r261 resolved body');
  assert.equal(resolved.entry.revision, 2);
  assert.notEqual(store.get(loserOk.id).entry.archivedAt, null);
});

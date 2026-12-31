import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';

/**
 * Round 263 (8.6.210) — boundary algebra requires every exception item to be a string.
 *
 * `normalizeExceptions` checked `Array.isArray(list)` and then ran `String(item).trim()` on every item, so a non-string
 * item was silently coerced: `null` became "null", `123` became "123", `true` became "true", an object became
 * "[object Object]" — in relax / tighten (including addExceptions / removeExceptions), merge, resolve, and the
 * split / synthesize children (validateChild). The error message already said "exceptions must be an array of
 * strings" and the host tools / MCP write facade already reject non-string items; only boundary algebra coerced.
 */

const boundaryFields = (scopes, extra = {}) => ({
  ...workspaceFields(scopes),
  class: 'boundary',
  trustSource: 'user',
  status: 'active',
  title: 'r263 boundary alpha',
  body: 'r263 boundary body',
  whenCondition: 'must keep r263 boundary intact',
  strength: 'hard',
  exceptions: [],
  evidence: { quote: 'q' },
  ...extra,
});

const countRows = (store) => store.db.prepare('SELECT COUNT(*) AS c FROM memory').get().c;

test('relax and tighten refuse non-string exceptions/addExceptions/removeExceptions and write nothing', (t) => {
  const { store, scopes } = openTestStore(t);
  const entry = store.write(boundaryFields(scopes, { title: 'r263 boundary alpha', exceptions: ['existing'] })).entry;
  assert.deepEqual(entry.flags, []);

  for (const [op, bad] of [
    ['relax', { exceptions: [null] }],
    ['relax', { exceptions: ['ok', true] }],
    ['relax', { addExceptions: [123] }],
    ['relax', { addExceptions: ['ok', { x: 1 }] }],
    ['tighten', { removeExceptions: [{}] }],
    ['tighten', { exceptions: [7] }],
  ]) {
    const before = store.get(entry.id).entry;
    const strength = op === 'relax' ? 'soft' : 'hard';
    assert.throws(
      () => applyBoundaryOperation(store, op, { id: entry.id, strength, ...bad, reason: 'r263 non-string exception' }),
      /exceptions must be an array of strings/,
      `${op} ${JSON.stringify(bad)} must refuse non-string exception items`,
    );
    const after = store.get(entry.id).entry;
    assert.equal(after.revision, before.revision, `${op} must not write a revision`);
    assert.deepEqual(after.exceptions, ['existing']);
    assert.equal(after.strength, before.strength);
  }

  // String items still trim / drop empties / de-duplicate, and an empty list still clears them.
  const relaxed = applyBoundaryOperation(store, 'relax', {
    id: entry.id,
    strength: 'soft',
    exceptions: ['  alpha  ', 'alpha', '', 'beta'],
    reason: 'r263 string exceptions',
  });
  assert.deepEqual(relaxed.entry.exceptions, ['alpha', 'beta']);
  const cleared = applyBoundaryOperation(store, 'tighten', {
    id: entry.id,
    strength: 'hard',
    exceptions: [],
    reason: 'r263 clear exceptions',
  });
  assert.deepEqual(cleared.entry.exceptions, []);
});

test('merge, resolve, split and synthesize refuse non-string exception items and leave the store untouched', (t) => {
  const { store, scopes } = openTestStore(t);
  const target = store.write(boundaryFields(scopes, { title: 'r263 boundary target' })).entry;
  const source = store.write(boundaryFields(scopes, { title: 'r263 boundary source' })).entry;
  assert.throws(
    () => applyBoundaryOperation(store, 'merge', {
      targetId: target.id,
      sourceIds: [source.id],
      exceptions: [null],
      reason: 'r263 merge non-string exception',
    }),
    /exceptions must be an array of strings/,
  );
  assert.equal(store.get(target.id).entry.revision, 1);
  assert.equal(store.get(source.id).entry.status, 'active');

  const winner = store.write(boundaryFields(scopes, { title: 'r263 boundary winner', strength: 'soft' })).entry;
  const loser = store.write(boundaryFields(scopes, { title: 'r263 boundary loser' })).entry;
  assert.throws(
    () => applyBoundaryOperation(store, 'resolve', {
      winnerId: winner.id,
      loserIds: [loser.id],
      exceptions: [false],
      reason: 'r263 resolve non-string exception',
    }),
    /exceptions must be an array of strings/,
  );
  assert.equal(store.get(winner.id).entry.revision, 1);
  assert.equal(store.get(loser.id).entry.archivedAt, null);

  const parent = store.write(boundaryFields(scopes, { title: 'r263 boundary split parent' })).entry;
  const rowsBeforeSplit = countRows(store);
  assert.throws(
    () => applyBoundaryOperation(store, 'split', {
      id: parent.id,
      children: [
        { title: 'r263 boundary child alpha', body: 'r263 boundary child body', constraint: 'must keep r263 child alpha intact', exceptions: ['ok'] },
        { title: 'r263 boundary child beta', body: 'r263 boundary child body', constraint: 'must keep r263 child intact', exceptions: [7] },
      ],
      reason: 'r263 split non-string exception',
    }),
    /exceptions must be an array of strings/,
  );
  assert.equal(countRows(store), rowsBeforeSplit, 'split must not write the first child before refusing the second');
  assert.equal(store.get(parent.id).entry.archivedAt, null);

  const synthA = store.write(boundaryFields(scopes, { title: 'r263 boundary synth alpha' })).entry;
  const synthB = store.write(boundaryFields(scopes, { title: 'r263 boundary synth beta' })).entry;
  const rowsBeforeSynth = countRows(store);
  assert.throws(
    () => applyBoundaryOperation(store, 'synthesize', {
      sourceIds: [synthA.id, synthB.id],
      boundary: {
        title: 'r263 boundary synth result',
        body: 'r263 boundary synth body',
        constraint: 'must keep r263 synth intact',
        exceptions: [null],
      },
      reason: 'r263 synthesize non-string exception',
    }),
    /exceptions must be an array of strings/,
  );
  assert.equal(countRows(store), rowsBeforeSynth);
  assert.equal(store.get(synthA.id).entry.status, 'active');
  assert.equal(store.get(synthB.id).entry.status, 'active');

  // Ordinary string children still split with trimmed, de-duplicated exceptions.
  const split = applyBoundaryOperation(store, 'split', {
    id: parent.id,
    children: [
      { title: 'r263 boundary split alpha', body: 'r263 boundary split body', constraint: 'must keep r263 split alpha intact', exceptions: ['  one  ', 'one', 'two'] },
      { title: 'r263 boundary split beta', body: 'r263 boundary split body', constraint: 'must keep r263 split beta intact', exceptions: [] },
    ],
    reason: 'r263 valid split',
  });
  assert.equal(split.entries.length, 2);
  assert.deepEqual(split.entries[0].exceptions, ['one', 'two']);
  assert.deepEqual(split.entries[1].exceptions, []);
  assert.notEqual(store.get(parent.id).entry.archivedAt, null);
});

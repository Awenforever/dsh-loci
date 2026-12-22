import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 93 (8.6.51) — an explicitly emptied lesson field is cleared, an omitted one is still inherited.
 *
 * #lessonFields cleans a supplied empty string to null, and update() then used `lesson.x ?? head.row.x`. So
 * store.update(id, { attempt: '' }) (or null) silently kept the old attempt / next / outcome / whenCondition: the
 * caller could never clear a field once it had a value. A supplied field's cleaned value now wins; omitted fields
 * inherit the previous shape as before.
 */
test('R93: explicit empty or null clears lesson fields on update while omitted fields are still inherited', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const original = store.write({
    ...fields, class: 'episode', title: 'R93 episode original', body: 'R93 episode body',
    whenCondition: 'when r93 runs', attempt: 'tried r93', outcome: 'observed r93', next: 'do r93 next',
  }).entry;

  // Omitted: everything inherited (including after 8.6.50's body inheritance).
  const renamed = store.update(original.id, { title: 'R93 episode renamed' }).entry;
  assert.equal(renamed.revision, 2);
  assert.equal(renamed.body, 'R93 episode body');
  assert.equal(renamed.whenCondition, 'when r93 runs');
  assert.equal(renamed.attempt, 'tried r93');
  assert.equal(renamed.outcome, 'observed r93');
  assert.equal(renamed.next, 'do r93 next');

  // Explicit empty string clears just that field.
  const noAttempt = store.update(original.id, { attempt: '' }).entry;
  assert.equal(noAttempt.revision, 3);
  assert.equal(noAttempt.attempt, null, 'an explicit empty attempt clears it');
  assert.equal(noAttempt.outcome, 'observed r93', 'the other lesson fields are inherited');
  assert.equal(noAttempt.next, 'do r93 next');
  assert.equal(noAttempt.whenCondition, 'when r93 runs');
  assert.equal(noAttempt.body, 'R93 episode body', 'the omitted body is kept');
  const rawAttempt = store.db.prepare('SELECT attempt, outcome, next_step, when_condition FROM memory WHERE id = ? AND revision = 3').get(original.id);
  assert.deepEqual({ ...rawAttempt }, { attempt: null, outcome: 'observed r93', next_step: 'do r93 next', when_condition: 'when r93 runs' });

  // Whitespace-only counts as empty; explicit null also clears; omitted fields stay.
  const noNext = store.update(original.id, { next: '   ' }).entry;
  assert.equal(noNext.next, null, 'whitespace-only next cleans to empty and clears');
  assert.equal(noNext.attempt, null, 'the previously cleared attempt stays cleared when omitted');
  assert.equal(noNext.outcome, 'observed r93');
  assert.equal(noNext.whenCondition, 'when r93 runs');
  const noOutcome = store.update(original.id, { outcome: null }).entry;
  assert.equal(noOutcome.outcome, null, 'an explicit null clears outcome');
  assert.equal(noOutcome.whenCondition, 'when r93 runs');
  assert.equal(noOutcome.next, null);
  const noWhen = store.update(original.id, { whenCondition: '' }).entry;
  assert.equal(noWhen.revision, 6);
  assert.equal(noWhen.whenCondition, null, 'an explicit empty whenCondition clears it');
  assert.equal(noWhen.attempt, null);
  assert.equal(noWhen.outcome, null);
  assert.equal(noWhen.next, null);
  assert.equal(noWhen.body, 'R93 episode body');

  // A later non-empty value still sets the field again.
  const reset = store.update(original.id, { attempt: 'second try', outcome: 'second outcome' }).entry;
  assert.equal(reset.attempt, 'second try');
  assert.equal(reset.outcome, 'second outcome');
  assert.equal(reset.next, null, 'fields omitted after a clear stay cleared');
  assert.equal(reset.whenCondition, null);

  // Procedure: whenCondition is clearable while the procedure shape is untouched.
  const proc = store.write({ ...fields, class: 'procedure', title: 'R93 procedure', body: 'R93 procedure body', goal: 'ship r93', outcomeKey: 'shipped r93', steps: ['step one', 'step two'], verifyCmd: 'node --version', whenCondition: 'when releasing r93' }).entry;
  const procNoWhen = store.update(proc.id, { whenCondition: '' }).entry;
  assert.equal(procNoWhen.whenCondition, null, 'a procedure whenCondition can be cleared explicitly');
  assert.equal(procNoWhen.body, 'R93 procedure body');
  assert.equal(procNoWhen.goal, 'ship r93');
  assert.equal(procNoWhen.outcomeKey, 'shipped r93');
  assert.deepEqual(procNoWhen.steps, ['step one', 'step two']);
  assert.equal(procNoWhen.verifyCmd, 'node --version');
  const procRenamed = store.update(proc.id, { title: 'R93 procedure renamed' }).entry;
  assert.equal(procRenamed.whenCondition, null, 'the cleared whenCondition stays cleared when omitted later');
  assert.equal(procRenamed.goal, 'ship r93');
  assert.equal(procRenamed.body, 'R93 procedure body');
});

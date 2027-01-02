import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 319 — loci_revise's class-mismatch guard omitted `steps`.
 *
 * The revise handler builds its structured fields only for the entry's own class and its own comment says "a class
 * mismatch or empty value is refused before any write". The takeOnly() table guarded goal / outcomeKey / verifyCmd /
 * constraint / exceptions / attempt / outcome / next, but not steps: on 8.6.263 a boundary or episode modify carrying
 * `steps` (and a compress carrying `steps`) succeeded, wrote a new revision and returned fieldsUpdated [] — the steps
 * were silently dropped while the caller was told the revise changed the entry. Now steps joins the guard table:
 * non-procedures and non-modify actions are refused before any write, while a procedure modify still updates steps.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = { agent: { session: { id: 'session-r319-steps', header: { cwd: opened.home } } }, signal: { aborted: false } };
  const call = (name, args) => byName.get(name).execute(args, exec);
  const base = workspaceFields(opened.scopes);
  const boundary = opened.store.write({
    ...base, class: 'boundary', trustSource: 'user', title: 'r319 boundary rule',
    body: 'Install through the plugin manager.', strength: 'hard', whenCondition: 'r319 boundary constraint',
  }).entry;
  const episode = opened.store.write({
    ...base, class: 'episode', trustSource: 'user', title: 'r319 episode fact',
    body: 'The first body of the episode.', whenCondition: 'r319 situation',
    attempt: 'first attempt', outcome: 'first outcome', next: 'first next step',
  }).entry;
  const procedure = opened.store.write({
    ...base, class: 'procedure', trustSource: 'user', title: 'r319 procedure steps',
    body: 'Before a release, follow the steps.', goal: 'r319 goal', outcomeKey: 'r319 outcome',
    steps: ['read the config', 'sign the sheet'], verifyCmd: 'node --version', whenCondition: 'before release',
  }).entry;
  return { ...opened, call, procedure, boundary, episode };
}

test('steps on a non-procedure or a non-modify action is refused before any write', async (t) => {
  const h = harness(t);
  const cases = [
    [{ id: h.boundary.id, action: 'modify', content: 'new boundary body', steps: ['step on a boundary'] }, /steps can only be set on a procedure/],
    [{ id: h.episode.id, action: 'modify', content: 'new episode body', steps: ['step on an episode'] }, /steps can only be set on a procedure/],
    [{ id: h.episode.id, action: 'compress', content: 'compressed episode body', steps: ['step on compress'] }, /steps can only be set on a procedure/],
    [{ id: h.procedure.id, action: 'compress', content: 'compressed procedure body', steps: ['step on compress'] }, /can only be updated with action modify/],
    [{ id: h.procedure.id, action: 'modify', content: 'new procedure body', steps: [] }, /steps cannot be empty/],
  ];
  for (const [args, pattern] of cases) {
    await assert.rejects(() => h.call('loci_revise', args), pattern);
  }
  assert.equal(h.store.get(h.boundary.id).entry.revision, 1, 'a refused boundary revise must not write a revision');
  assert.equal(h.store.get(h.episode.id).entry.revision, 1, 'a refused episode revise must not write a revision');
  assert.equal(h.store.get(h.procedure.id).entry.revision, 1, 'a refused procedure revise must not write a revision');
  assert.equal(h.store.get(h.episode.id).entry.body, h.episode.body);
  assert.equal(h.store.get(h.boundary.id).entry.body, h.boundary.body);
  assert.equal(h.store.get(h.procedure.id).entry.body, h.procedure.body);
  assert.deepEqual(h.store.get(h.procedure.id).entry.steps, ['read the config', 'sign the sheet']);
});

test('a procedure modify still updates steps, and the sibling guards keep refusing their class mismatches', async (t) => {
  const h = harness(t);
  const value = await h.call('loci_revise', {
    id: h.procedure.id, action: 'modify', change: 'claim', reason: 'r319 steps updated',
    content: 'For v2 releases, follow the new steps.', steps: ['read the new config', 'sign the new sheet'],
  });
  assert.deepEqual(value.fieldsUpdated, ['steps']);
  const entry = h.store.get(h.procedure.id).entry;
  assert.equal(entry.revision, 2);
  assert.deepEqual(entry.steps, ['read the new config', 'sign the new sheet']);
  assert.equal(entry.goal, h.procedure.goal, 'fields not passed keep their previous values');
  assert.equal(entry.outcomeKey, h.procedure.outcomeKey);
  assert.equal(entry.verifyCmd, h.procedure.verifyCmd);

  await assert.rejects(
    () => h.call('loci_revise', { id: h.boundary.id, action: 'modify', content: 'new body', goal: 'nope' }),
    /goal can only be set on a procedure/,
  );
  await assert.rejects(
    () => h.call('loci_revise', { id: h.episode.id, action: 'modify', content: 'new body', constraint: 'nope' }),
    /constraint can only be set on a boundary/,
  );
  assert.equal(h.store.get(h.boundary.id).entry.revision, 1);
  assert.equal(h.store.get(h.episode.id).entry.revision, 1);
});

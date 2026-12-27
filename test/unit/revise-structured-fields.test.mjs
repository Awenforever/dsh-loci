import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 38 — loci_revise modify can update the structured fields recall renders beside the body (procedure goal /
 * steps / outcomeKey / verifyCmd / when, boundary constraint, episode when / attempt / outcome / next). Without this,
 * rewriting a procedure's body left the old goal and steps on screen next to the new claim (observed in the round-37
 * valentines real-model run). Body-only modify keeps the old behaviour but the tool result now says the structured
 * fields were left unchanged.
 */
function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = { agent: { session: { id: 'session-revise-fields', header: { cwd: opened.home } } }, signal: { aborted: false } };
  const call = (name, args) => byName.get(name).execute(args, exec);
  const text = (name, args, value) => byName.get(name).output.render(args, value).map((block) => block.text).join('\n');
  const base = workspaceFields(opened.scopes);
  const procedure = opened.store.write({
    ...base, class: 'procedure', trustSource: 'user', title: 'release code check',
    body: 'Before a release, read the code and record who confirmed it.', goal: 'read blue-lantern-42 before release',
    outcomeKey: 'release code confirmed', steps: ['read blue-lantern-42', 'sign the sheet'],
    verifyCmd: 'node scripts/cli.mjs --version', whenCondition: 'before releasing dsh-loci',
  }).entry;
  const boundary = opened.store.write({
    ...base, class: 'boundary', trustSource: 'user', title: 'never overwrite node_modules',
    body: 'Install through the plugin manager.', strength: 'hard', whenCondition: 'never overwrite node_modules',
  }).entry;
  const episode = opened.store.write({
    ...base, class: 'episode', trustSource: 'user', title: 'the session log could not be reopened',
    body: 'A recall message was written with no id.', whenCondition: 'after a recall message lost its id',
    attempt: 'reopen the session', outcome: 'the log stayed unreadable', next: 'include the id',
  }).entry;
  return { ...opened, byName, call, text, procedure, boundary, episode };
}

test('modify on a procedure updates goal, steps, outcomeKey, verifyCmd and when together with the new body', async (t) => {
  const h = harness(t);
  const value = await h.call('loci_revise', {
    id: h.procedure.id, action: 'modify', change: 'claim', reason: 'the code rotated to blue-lantern-99',
    content: 'Before a release, read blue-lantern-99 and record who confirmed it.',
    goal: 'read blue-lantern-99 before release', outcomeKey: 'release code 99 confirmed',
    steps: ['read blue-lantern-99', 'record the confirmer'], verifyCmd: 'node scripts/cli.mjs --version',
    when: 'before releasing dsh-loci 8.6.x',
  });
  const entry = h.store.get(h.procedure.id).entry;
  assert.equal(value.changed, true);
  assert.deepEqual(value.fieldsUpdated, ['goal', 'outcomeKey', 'verifyCmd', 'when', 'steps']);
  assert.equal(entry.revision, 2);
  assert.equal(entry.goal, 'read blue-lantern-99 before release');
  assert.equal(entry.outcomeKey, 'release code 99 confirmed');
  assert.deepEqual(entry.steps, ['read blue-lantern-99', 'record the confirmer']);
  assert.equal(entry.whenCondition, 'before releasing dsh-loci 8.6.x');
  assert.match(entry.body, /blue-lantern-99/);
  assert.equal(entry.lineage.change, 'claim');
  const rendered = h.text('loci_revise', {}, value);
  assert.match(rendered, /updated fields: goal, outcomeKey, verifyCmd, when, steps/);
  assert.doesNotMatch(rendered, /structured fields unchanged/);
});

test('modify without structured fields keeps them (explicit contract) and the result says they are unchanged', async (t) => {
  const h = harness(t);
  const value = await h.call('loci_revise', {
    id: h.procedure.id, action: 'modify', change: 'claim', reason: 'typo in the wording',
    content: 'Before a release, read blue-lantern-42 and record who signed off.',
  });
  const entry = h.store.get(h.procedure.id).entry;
  assert.deepEqual(value.fieldsUpdated, []);
  assert.equal(entry.goal, 'read blue-lantern-42 before release', 'old structured goal is kept when not passed');
  assert.deepEqual(entry.steps, ['read blue-lantern-42', 'sign the sheet']);
  assert.match(value.fieldsHint, /structured fields unchanged.*goal \/ steps \/ outcomeKey \/ when \/ verifyCmd/);
  assert.match(h.text('loci_revise', {}, value), /structured fields unchanged/);
});

test('modify on a boundary/episode updates constraint and episode fields', async (t) => {
  const h = harness(t);
  const bValue = await h.call('loci_revise', {
    id: h.boundary.id, action: 'modify', change: 'claim', reason: 'the rule was relaxed to a soft constraint',
    content: 'Install through the plugin manager unless this is a scratch profile.', constraint: 'never overwrite node_modules in a working profile',
  });
  const b = h.store.get(h.boundary.id).entry;
  assert.deepEqual(bValue.fieldsUpdated, ['constraint']);
  assert.equal(b.whenCondition, 'never overwrite node_modules in a working profile');
  assert.match(h.text('loci_revise', {}, bValue), /updated fields: constraint/);
  const eValue = await h.call('loci_revise', {
    id: h.episode.id, action: 'modify', change: 'wording', reason: 'add detail',
    content: 'A recall message was written with no id, so the session could not be reopened.',
    when: 'after a recall message is missing its id', attempt: 'reopen the session from the message',
    outcome: 'the log remained unreadable', next: 'retry with the id printed',
  });
  const e = h.store.get(h.episode.id).entry;
  assert.deepEqual(eValue.fieldsUpdated, ['when', 'attempt', 'outcome', 'next']);
  assert.equal(e.whenCondition, 'after a recall message is missing its id');
  assert.equal(e.attempt, 'reopen the session from the message');
  assert.equal(e.outcome, 'the log remained unreadable');
  assert.equal(e.next, 'retry with the id printed');
});

test('class mismatches, empty steps and non-modify actions are refused before any write', async (t) => {
  const h = harness(t);
  const cases = [
    [{ id: h.boundary.id, action: 'modify', content: 'new body', goal: 'nope' }, /goal can only be set on a procedure/],
    [{ id: h.procedure.id, action: 'modify', content: 'new body', constraint: 'nope' }, /constraint can only be set on a boundary/],
    [{ id: h.boundary.id, action: 'modify', content: 'new body', when: 'nope' }, /when can only be set on a procedure or episode/],
    [{ id: h.procedure.id, action: 'modify', content: 'new body', steps: [] }, /steps cannot be empty/],
    [{ id: h.procedure.id, action: 'compress', content: 'short body', goal: 'nope' }, /can only be updated with action modify/],
    [{ id: h.episode.id, action: 'modify', content: 'new body', verifyCmd: 'nope' }, /verifyCmd can only be set on a procedure/],
  ];
  for (const [args, pattern] of cases) {
    await assert.rejects(() => h.call('loci_revise', args), pattern);
  }
  for (const seeded of [h.procedure, h.boundary, h.episode]) {
    const entry = h.store.get(seeded.id).entry;
    assert.equal(entry.revision, 1, 'a refused revise must not write a new revision');
    assert.equal(entry.goal, seeded.goal ?? null);
    assert.equal(entry.whenCondition, seeded.whenCondition ?? null);
  }
});

test('modify can rename the entry with title; claim does not inherit the old title, wording keeps it as an alias', async (t) => {
  const h = harness(t);
  const claim = await h.call('loci_revise', {
    id: h.procedure.id, action: 'modify', change: 'claim', reason: 'the procedure now covers the v2 release',
    title: 'release code check v2', content: 'For v2 releases, read blue-lantern-99 and record who confirmed it.',
    goal: 'read blue-lantern-99 for v2 releases',
  });
  const p = h.store.get(h.procedure.id).entry;
  assert.equal(p.title, 'release code check v2');
  assert.deepEqual(claim.fieldsUpdated, ['title', 'goal']);
  assert.equal(p.aliases.includes('release code check'), false, 'a claim change does not keep the old title searchable');
  assert.match(h.text('loci_revise', {}, claim), /updated fields: title, goal/);
  const wording = await h.call('loci_revise', {
    id: h.boundary.id, action: 'modify', change: 'wording', reason: 'clearer title',
    title: 'never overwrite installed dependencies', content: 'Install through the plugin manager.',
  });
  const b = h.store.get(h.boundary.id).entry;
  assert.equal(b.title, 'never overwrite installed dependencies');
  assert.deepEqual(wording.fieldsUpdated, ['title']);
  assert.ok(b.aliases.includes('neveroverwritenodemodules'), 'a wording change keeps the old title as an alias');
  await assert.rejects(() => h.call('loci_revise', { id: h.episode.id, action: 'compress', content: 'short', title: 'nope' }), /can only be updated with action modify/);
});

test('claim/reversal modify that updates only some structured fields reports the kept ones (stale-fields hint)', async (t) => {
  const h = harness(t);
  const partial = await h.call('loci_revise', {
    id: h.procedure.id, action: 'modify', change: 'claim', reason: 'the code rotated to blue-lantern-99',
    content: 'Before a release, read blue-lantern-99 and record who confirmed it.', goal: 'read blue-lantern-99 before release',
  });
  assert.deepEqual(partial.fieldsUpdated, ['goal']);
  assert.equal(partial.entry.goal, 'read blue-lantern-99 before release');
  assert.deepEqual(partial.entry.steps, ['read blue-lantern-42', 'sign the sheet'], 'steps not passed are kept, not guessed');
  assert.match(partial.fieldsHint, /^structured fields not updated: steps \/ outcomeKey \/ when \/ verifyCmd keep their previous values/);
  assert.match(partial.fieldsHint, /title was not changed; pass title if the old title no longer fits\.$/);
  const rendered = h.text('loci_revise', {}, partial);
  assert.match(rendered, /updated fields: goal/);
  assert.match(rendered, /structured fields not updated: steps \/ outcomeKey \/ when \/ verifyCmd/);
  // Boundary: renaming alone on a reversal still leaves the constraint and (since 8.6.174, when the model can write
  // exceptions through loci_revise) the exceptions list; the hint names both kept fields.
  const boundary = await h.call('loci_revise', {
    id: h.boundary.id, action: 'modify', change: 'reversal', reason: 'the rule changed', title: 'never overwrite node_modules in a working profile',
    content: 'Install through the plugin manager; scratch profiles are the only exception.',
  });
  assert.deepEqual(boundary.fieldsUpdated, ['title']);
  assert.match(boundary.fieldsHint, /^structured fields not updated: constraint \/ exceptions keep their previous values/);
  assert.doesNotMatch(boundary.fieldsHint, /title was not changed/);
  // Wording edits are not treated as a changed claim: a partial wording update gets no stale hint.
  const wording = await h.call('loci_revise', {
    id: h.episode.id, action: 'modify', change: 'wording', reason: 'clearer next step only',
    content: 'A recall message was written with no id; include the request id next time.', next: 'include the request id',
  });
  assert.deepEqual(wording.fieldsUpdated, ['next']);
  assert.equal(wording.fieldsHint, undefined);
  // Every structured field plus title passed on a reversal: nothing kept, so no hint.
  const full = await h.call('loci_revise', {
    id: h.procedure.id, action: 'modify', change: 'reversal', reason: 'all fields revised', title: 'release code check v3',
    content: 'For v3 releases, read blue-lantern-99, record the confirmer and sign.', goal: 'read blue-lantern-99 before release',
    outcomeKey: 'release code 99 confirmed', verifyCmd: 'node --version', when: 'before releasing dsh-loci 8.6.x', steps: ['read blue-lantern-99', 'sign the sheet'],
  });
  assert.equal(full.fieldsHint, undefined);
  assert.deepEqual(full.fieldsUpdated, ['title', 'goal', 'outcomeKey', 'verifyCmd', 'when', 'steps']);
});

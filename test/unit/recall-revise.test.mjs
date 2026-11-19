import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * The two new entry points: `loci_recall` (read) and `loci_revise` (change).
 *
 * The properties under test are the ones a wrong implementation would still pass a smoke test on: recall must group
 * by usability rather than by relevance score, every entry must carry a readable clock, boundaries must not be given
 * an age band they do not have, and `keep` must reset drift while leaving the words alone.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({
    store: opened.store,
    config: (key) => DEFAULTS[key],
    log: undefined,
  });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-tools-v2', header: { cwd: opened.home } } },
    signal: { aborted: false },
  };
  const call = (name, args) => byName.get(name).execute(args, exec);
  const text = (name, args, value) =>
    byName
      .get(name)
      .output.render(args, value)
      .map((block) => block.text)
      .join('\n');
  return { ...opened, byName, call, text };
}

const seed = (store, scopes) => {
  const procedure = store.write({
    ...workspaceFields(scopes),
    class: 'procedure',
    class: 'procedure',
    trustSource: 'user',
    title: 'take a real screenshot of the running UI',
    body: 'Drive the page over CDP and capture it.',
    goal: 'prove a UI change actually rendered',
    outcomeKey: 'a png of the live window',
    steps: ['read the key', 'sign a cookie', 'open the page', 'capture'],
    verifyCmd: 'node scripts/diag/dsh-ui-shot.mjs',
  }).entry;
  const boundary = store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    class: 'boundary',
    trustSource: 'user',
    title: 'never overwrite node_modules',
    body: 'Install through the plugin manager.',
    strength: 'hard',
  }).entry;
  const episode = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    class: 'episode',
    trustSource: 'user',
    title: 'the session log could not be reopened',
    body: 'A recall message was written with no id.',
  }).entry;
  return { procedure, boundary, episode };
};

test('loci_recall exists and takes no required arguments', (t) => {
  const { byName } = harness(t);
  const recall = byName.get('loci_recall');
  assert.ok(recall !== undefined, 'loci_recall must be registered');
  assert.deepEqual(recall.parameters.required, [], 'recall needs no arguments: it can list what needs attention');
});

test('recall groups procedures before boundaries before episodes', async (t) => {
  const { store, scopes, call, text } = harness(t);
  seed(store, scopes);

  const value = await call('loci_recall', { query: 'screenshot', limit: 5 });
  const rendered = text('loci_recall', { query: 'screenshot' }, value);

  const atProcedure = rendered.indexOf('procedures —');
  const atBoundary = rendered.indexOf('boundaries —');
  const atEpisode = rendered.indexOf('episodes —');
  // Absent group headers have index -1, so only compare the ones that are present, in order.
  const present = [atProcedure, atBoundary, atEpisode].filter((index) => index >= 0);
  const sorted = [...present].sort((a, b) => a - b);
  assert.deepEqual(present, sorted, 'groups must appear in order of usability, not relevance');
  assert.ok(atProcedure >= 0, 'the procedure should be found and shown first');
});

test('every recalled entry carries a readable clock', async (t) => {
  const { store, scopes, call } = harness(t);
  seed(store, scopes);

  const value = await call('loci_recall', { query: 'screenshot', limit: 5 });
  const all = Object.values(value.groups).flat();
  assert.ok(all.length > 0, 'something should be recalled');
  for (const entry of all) {
    assert.equal(typeof entry.muNow, 'number', `${entry.id}: muNow must be a number`);
    assert.equal(typeof entry.muProcessed, 'number', `${entry.id}: muProcessed must be a number`);
    assert.equal(typeof entry.drift, 'number', `${entry.id}: drift must be a number`);
    assert.ok(entry.drift >= 0, `${entry.id}: drift cannot be negative`);
    assert.equal(entry.drift, entry.muNow - entry.muProcessed, `${entry.id}: drift must be the difference`);
  }
});

test('a boundary gets no age band, because a constraint does not age', async (t) => {
  const { store, scopes, call } = harness(t);
  seed(store, scopes);

  const value = await call('loci_recall', { query: 'node_modules', limit: 5 });
  for (const entry of value.groups.boundary ?? []) {
    assert.equal(entry.band, null, 'a boundary must not be labelled fresh/aging/stale');
  }
});

test('an entry that has travelled gets a band that reflects it', async (t) => {
  const { store, scopes, call } = harness(t);
  const { episode } = seed(store, scopes);

  // Push the clock far past the last look, the way real use would.
  store.db.prepare('UPDATE memory SET mu_processed = 0 WHERE id = ?').run(episode.id);
  store.db.prepare("UPDATE meta SET value = '600' WHERE key = 'mu_now'").run();

  const value = await call('loci_recall', { query: 'session log', limit: 5 });
  const found = [...(value.groups.episode ?? []), ...(value.groups.boundary ?? [])].find((row) => row.id === episode.id);
  assert.ok(found !== undefined, 'the episode should be recalled');
  assert.equal(found.band, 'stale', `drift ${found.drift} should read as stale`);
});

test('keep resets drift and changes nothing else', async (t) => {
  const { store, scopes, call } = harness(t);
  const { episode } = seed(store, scopes);

  store.db.prepare('UPDATE memory SET mu_processed = 0 WHERE id = ?').run(episode.id);
  store.db.prepare("UPDATE meta SET value = '600' WHERE key = 'mu_now'").run();
  const before = store.get(episode.id).entry;

  const value = await call('loci_revise', { id: episode.id, action: 'keep' });
  const after = store.get(episode.id).entry;

  assert.equal(value.changed, false, 'keep is not a change');
  assert.equal(after.revision, before.revision, 'keep must not invent a revision for an edit that never happened');
  assert.equal(after.body, before.body, 'keep must not touch the text');
  assert.equal(after.drift ?? store.muNow() - after.muProcessed, 0, 'keep must reset the clock reading');
  assert.ok(store.muNow() - after.muProcessed < 1, 'drift should be back to zero after keep');
});

test('contest refuses a doubt with no observation', async (t) => {
  const { store, scopes, call } = harness(t);
  const { boundary } = seed(store, scopes);

  await assert.rejects(
    () => call('loci_revise', { id: boundary.id, action: 'contest', kind: 'too-strong' }),
    /requires evidence/,
    'a doubt without an observation is a guess',
  );
});

test('contest records the doubt and leaves the entry alone', async (t) => {
  const { store, scopes, call } = harness(t);
  const { boundary } = seed(store, scopes);
  const before = store.get(boundary.id).entry;

  const value = await call('loci_revise', {
    id: boundary.id,
    action: 'contest',
    kind: 'too-strong',
    evidence: 'the install failed because the plugin manager needed the same write',
  });
  const after = store.get(boundary.id).entry;

  assert.equal(value.changed, false);
  assert.equal(after.revision, before.revision, 'a contest does not rewrite anything');
  assert.equal(after.strength, before.strength, 'a contest does not unilaterally weaken a constraint');
  assert.equal(value.contest.kind, 'too-strong');
  assert.ok(value.contest.evidence.includes('plugin manager'), 'the observation is what gets stored');
});

test('a revision through revise carries the change kind', async (t) => {
  const { store, scopes, call } = harness(t);
  const { episode } = seed(store, scopes);

  await call('loci_revise', {
    id: episode.id,
    action: 'modify',
    content: 'A recall message was written with no id, so the session could not be reopened.',
    change: 'claim',
    reason: 'the consequence was missing',
  });

  const after = store.get(episode.id).entry;
  assert.equal(after.lineage.change, 'claim');
  // The old title no longer describes the entry, so it must not be inherited as an alias.
  assert.deepEqual(after.aliases, []);
});

test('revise refuses a rewrite with no content', async (t) => {
  const { store, scopes, call } = harness(t);
  const { episode } = seed(store, scopes);

  await assert.rejects(
    () => call('loci_revise', { id: episode.id, action: 'compress', reason: 'too long' }),
    /requires content/,
    'a rewrite action without a rewritten body is a no-op pretending to be work',
  );
});

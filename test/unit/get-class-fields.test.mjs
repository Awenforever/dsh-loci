import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

async function getText(store, home, id) {
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const get = defs.find((d) => d.name === 'loci_get');
  const exec = { agent: { session: { id: 'session-get-fields', header: { cwd: home } } }, signal: { aborted: false } };
  const value = await get.execute({ id }, exec);
  return get.output.render({}, value).map((b) => b.text).join('\n');
}

test('loci_get shows boundary strength, exceptions and lineage written by boundary-algebra operations', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const b = store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    title: 'no unapproved production writes',
    body: 'Ask the operator and verify the backup before any production write.',
    whenCondition: 'must not write production without operator approval',
    strength: 'hard',
    evidence: { quote: 'observed a production near miss' },
    trustSource: 'tool',
    status: 'active',
  }).entry;
  applyBoundaryOperation(store, 'relax', { id: b.id, strength: 'soft', addExceptions: ['read-only dashboards', 'staging replica'], reason: 'read paths and staging are legitimate' });
  const text = await getText(store, home, b.id);
  assert.match(text, /strength: soft/);
  assert.match(text, /exceptions: read-only dashboards; staging replica/);
  assert.match(text, /lineage: .*derivedFromBoundary/);
});

test('loci_get shows procedure goal/outcome/steps and labels verifyCmd as not run yet', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const p = store.write({
    ...workspaceFields(scopes),
    class: 'procedure',
    title: 'verify label in get',
    body: 'A procedure used to check what loci_get renders.',
    goal: 'render the procedure shape',
    outcomeKey: 'get output shows goal and outcome',
    steps: ['first check', 'second check'],
    verifyCmd: 'node --check example.js',
    evidence: { quote: 'observed in a test' },
    trustSource: 'tool',
    status: 'active',
  }).entry;
  const text = await getText(store, home, p.id);
  assert.match(text, /goal: render the procedure shape/);
  assert.match(text, /outcome: get output shows goal and outcome/);
  assert.match(text, /step 1: first check/);
  assert.match(text, /step 2: second check/);
  assert.match(text, /verify \(not run yet\): node --check example\.js/);
});

test('loci_recall renders boundary exceptions/lineage and procedure outcome', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const b = store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    title: 'recall boundary exception visibility',
    body: 'Ask the operator before any production write in this special recall fixture.',
    whenCondition: 'must not write production without operator approval',
    strength: 'hard',
    evidence: { quote: 'observed in a test' },
    trustSource: 'tool',
    status: 'active',
  }).entry;
  applyBoundaryOperation(store, 'relax', { id: b.id, strength: 'soft', addExceptions: ['recall fixture exception'], reason: 'recall test' });
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const recall = defs.find((d) => d.name === 'loci_recall');
  const exec = { agent: { session: { id: 'session-recall-fields', header: { cwd: home } } }, signal: { aborted: false } };
  const value = await recall.execute({ query: 'recall boundary exception visibility' }, exec);
  const text = recall.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /strength: soft/);
  assert.match(text, /exceptions: recall fixture exception/);
  assert.match(text, /lineage: .*derivedFromBoundary/);
});
test('loci_recall shows strength: hard explicitly for an untouched boundary', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    title: 'recall hard boundary visibility',
    body: 'A hard boundary that must name its strength explicitly in recall test fixture.',
    whenCondition: 'must never touch production without approval',
    strength: 'hard',
    evidence: { quote: 'observed in a test' },
    trustSource: 'tool',
    status: 'active',
  });
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const recall = defs.find((d) => d.name === 'loci_recall');
  const exec = { agent: { session: { id: 'session-recall-hard', header: { cwd: home } } }, signal: { aborted: false } };
  const value = await recall.execute({ query: 'recall hard boundary visibility' }, exec);
  const text = recall.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /strength: hard/);
});

test('loci_get shows the live branches under the procedure goal, marks interchangeable outcomes, and omits them on historical reads', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const mk = (title, when, outcome) => store.write({
    ...fields, class: 'procedure', title, body: `body for ${title}`, goal: 'deploy the service', whenCondition: when,
    outcomeKey: outcome, steps: ['one', 'two'], verifyCmd: 'node --check example.js', evidence: { quote: 'observed in a test' }, trustSource: 'tool', status: 'active',
  }).entry;
  const a = mk('staging route', 'staging', 'service healthy');
  const b = mk('production route', 'production', 'Service Healthy');
  const c = mk('canary route', 'canary', 'canary metrics green');
  let text = await getText(store, home, a.id);
  assert.match(text, /branches under this goal \(in use\): 3/);
  assert.ok(text.includes('- this: when: staging · outcome: service healthy · interchangeable with another live branch (same outcome)'), text);
  const altLine = text.split('\n').find((line) => line.trim().startsWith(`- ${b.id}:`));
  assert.ok(altLine !== undefined, 'the sibling branch id is printed');
  assert.ok(altLine.includes('when: production · outcome: Service Healthy · interchangeable with this (same outcome) · title: production route'), altLine);
  const otherLine = text.split('\n').find((line) => line.trim().startsWith(`- ${c.id}:`));
  assert.ok(otherLine !== undefined && otherLine.includes('when: canary') && otherLine.includes('title: canary route'), otherLine);
  assert.equal(otherLine.includes('interchangeable'), false, 'a different outcome is not called interchangeable');

  // Historical reads describe a past instant: they must not mix today's live sibling tree into the answer.
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const get = defs.find((d) => d.name === 'loci_get');
  const exec = { agent: { session: { id: 'session-get-branches', header: { cwd: home } } }, signal: { aborted: false } };
  const old = await get.execute({ id: a.id, revision: 1 }, exec);
  const oldText = get.output.render({}, old).map((b) => b.text).join('\n');
  assert.equal(oldText.includes('branches under this goal'), false);

  // Archiving the alternatives: the live view collapses to "only live branch"; reading the archived branch shows the
  // remaining live sibling and says that this procedure itself is not among the live branches.
  store.archive(b.id, true, { actor: 'panel', reason: 'retired route' });
  store.archive(c.id, true, { actor: 'panel', reason: 'retired route' });
  text = await getText(store, home, a.id);
  assert.match(text, /branches under this goal \(in use\): this is the only live branch/);
  const archivedText = await getText(store, home, b.id);
  assert.match(archivedText, /other live branches under the same goal \(in use\): 1/);
  assert.ok(archivedText.includes(`- ${a.id}: when: staging · outcome: service healthy`), archivedText);
  assert.match(archivedText, /this procedure is not among the live branches now: archived, soft-deleted, closed or withheld/);
  assert.equal(archivedText.includes(`- ${c.id}:`), false, 'the other archived branch is not offered');
});

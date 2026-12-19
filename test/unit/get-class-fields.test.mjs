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
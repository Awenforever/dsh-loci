import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { buildProcedureForest, formatProcedureForest, normalizeTreeKey, readProcedureForest } from '../../src/host/store/procedure-tree.js';

function procedure(store, scopes, fields) {
  return store.write({
    ...workspaceFields(scopes),
    class: 'procedure',
    title: fields.title,
    body: fields.body ?? 'Use the documented path and verify the result.',
    goal: fields.goal,
    whenCondition: fields.when ?? null,
    steps: fields.steps ?? ['do the thing', 'verify it'],
    outcomeKey: fields.outcome,
    verifyCmd: fields.verifyCmd ?? 'node --check example.js',
    evidence: { quote: 'observed end-to-end' },
    trustSource: 'tool',
    status: 'active',
  }).entry;
}

test('procedure tree v0 groups branches under one normalized goal and flags interchangeable outcomes', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = procedure(store, scopes, { title: 'deploy via script A', goal: 'Deploy service', when: 'staging', outcome: 'service healthy' });
  const b = procedure(store, scopes, { title: 'deploy via script B', goal: ' deploy   service ', when: 'production', outcome: 'Service Healthy' });
  const c = procedure(store, scopes, { title: 'rollback quickly', goal: 'Roll back', when: 'incident', outcome: 'previous version live' });
  const forest = readProcedureForest(store.db);
  assert.equal(forest.procedureCount, 3);
  assert.equal(forest.goalCount, 2);
  assert.equal(forest.multiBranchGoalCount, 1);
  assert.equal(forest.interchangeableGroupCount, 1);
  const deploy = forest.roots.find((root) => root.goalKey === 'deploy service');
  assert.equal(deploy.branches.length, 2);
  assert.deepEqual(new Set(deploy.branches.map((branch) => branch.id)), new Set([a.id, b.id]));
  assert.equal(deploy.outcomes.length, 1);
  assert.equal(deploy.outcomes[0].interchangeable, true);
  assert.deepEqual(new Set(deploy.outcomes[0].procedureIds), new Set([a.id, b.id]));
  assert.ok(deploy.branches.every((branch) => branch.verifyState === 'not_run'));
  const rollback = forest.roots.find((root) => root.goalKey === 'roll back');
  assert.equal(rollback.multiBranch, false);
  assert.equal(rollback.outcomes[0].interchangeable, false);
  assert.ok(![a.id, b.id, c.id].includes(undefined));
  assert.match(formatProcedureForest(forest), /goal: Deploy service/);
});

test('procedure tree v0 keeps same goal with different outcomes as separate branches and does not invent groups', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = procedure(store, scopes, { title: 'fast path', goal: 'Import data', when: 'small file', outcome: 'imported via batch' });
  const b = procedure(store, scopes, { title: 'slow path', goal: 'Import data', when: 'large file', outcome: 'imported via stream' });
  const forest = readProcedureForest(store.db, { scopeKeys: [scopes.workspace] });
  const root = forest.roots.find((item) => item.goalKey === 'import data');
  assert.equal(root.branches.length, 2);
  assert.equal(root.outcomes.length, 2);
  assert.equal(forest.interchangeableGroupCount, 0);
  assert.deepEqual(new Set(root.branches.map((branch) => branch.id)), new Set([a.id, b.id]));
});

test('procedure tree lists only procedures in use: an archived branch disappears until it is unarchived', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = procedure(store, scopes, { title: 'deploy via script A', goal: 'Deploy service', when: 'staging', outcome: 'service healthy' });
  const b = procedure(store, scopes, { title: 'deploy via script B', goal: 'Deploy service', when: 'production', outcome: 'service healthy' });
  let forest = readProcedureForest(store.db);
  assert.equal(forest.procedureCount, 2);
  assert.equal(forest.multiBranchGoalCount, 1);
  const deployBefore = forest.roots.find((root) => root.goalKey === 'deploy service');
  assert.deepEqual(new Set(deployBefore.branches.map((branch) => branch.id)), new Set([a.id, b.id]));

  store.archive(b.id, true, { actor: 'panel', reason: 'retired route, set aside' });
  forest = readProcedureForest(store.db);
  assert.equal(forest.procedureCount, 1, 'an archived procedure is not counted as a live procedure');
  assert.equal(forest.multiBranchGoalCount, 0, 'with one branch archived the goal is no longer multi-branch');
  assert.equal(forest.interchangeableGroupCount, 0, 'archived alternatives are not offered as interchangeable routes');
  const deployAfterArchive = forest.roots.find((root) => root.goalKey === 'deploy service');
  assert.deepEqual(deployAfterArchive.branches.map((branch) => branch.id), [a.id]);
  assert.equal(formatProcedureForest(forest).includes(b.id), false, 'the CLI outline does not print the archived branch');

  store.archive(b.id, false, { actor: 'panel' });
  forest = readProcedureForest(store.db);
  assert.equal(forest.procedureCount, 2, 'unarchiving brings the branch back');
  assert.equal(forest.multiBranchGoalCount, 1);
  assert.equal(forest.interchangeableGroupCount, 1);
  const deployAgain = forest.roots.find((root) => root.goalKey === 'deploy service');
  assert.deepEqual(new Set(deployAgain.branches.map((branch) => branch.id)), new Set([a.id, b.id]));
});

test('procedure tree v0 is deterministic, handles missing goals and never writes', () => {
  const entries = [
    { id: 'm2', revision: 1, title: 'b', goal: ' Goal ', when_condition: 'x', outcome_key: 'O', steps: '["a"]', verify_cmd: 'v' },
    { id: 'm1', revision: 1, title: 'a', goal: 'goal', when_condition: 'y', outcome_key: 'o', steps: 'not json', verify_cmd: null },
    { id: 'm3', revision: 1, title: 'c', goal: null, when_condition: null, outcome_key: null, steps: [], verify_cmd: null },
  ];
  const one = buildProcedureForest(entries);
  const two = buildProcedureForest([...entries].reverse());
  assert.equal(JSON.stringify(one), JSON.stringify(two), 'input order does not change the tree');
  assert.equal(one.goalCount, 2);
  assert.equal(one.interchangeableGroupCount, 1);
  const missing = one.roots.find((root) => root.goalKey === '(missing goal)');
  assert.equal(missing.branches[0].id, 'm3');
  assert.equal(one.roots.find((root) => root.goalKey === 'goal').branches.find((b) => b.id === 'm1').steps.length, 0);
  assert.equal(normalizeTreeKey('  A\tB  '), 'a b');
});

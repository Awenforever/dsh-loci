import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import {
  branchContextFromForest,
  buildProcedureForest,
  formatProcedureForest,
  formatProcedureBranchLines,
  normalizeTreeKey,
  procedureBranchContext,
  readProcedureForest,
} from '../../src/host/store/procedure-tree.js';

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

test('branch context for one procedure marks this branch and its interchangeable alternatives, and hides none of the live siblings', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = procedure(store, scopes, { title: 'deploy staging', goal: 'Deploy service', when: 'staging', outcome: 'service healthy' });
  const b = procedure(store, scopes, { title: 'deploy production', goal: 'deploy   service', when: 'production', outcome: 'Service Healthy' });
  const c = procedure(store, scopes, { title: 'deploy canary', goal: 'Deploy service', when: 'canary', outcome: 'canary metrics green' });
  const forest = readProcedureForest(store.db);
  const entryA = store.get(a.id).entry;
  const ctx = branchContextFromForest(forest, entryA);
  assert.equal(ctx.goalKey, 'deploy service');
  assert.equal(ctx.entryListed, true);
  assert.equal(ctx.branches.length, 3);
  assert.deepEqual(ctx.branches.filter((branch) => branch.current).map((branch) => branch.id), [a.id]);
  assert.equal(ctx.branches.find((branch) => branch.id === b.id).interchangeable, true, 'same normalized outcome as this branch');
  assert.equal(ctx.branches.find((branch) => branch.id === c.id).interchangeable, false, 'a different outcome is another route, not an alternative');
  assert.deepEqual(new Set(ctx.interchangeableOutcome.procedureIds), new Set([a.id, b.id]));
  const lines = formatProcedureBranchLines(ctx);
  assert.equal(lines[0], 'branches under this goal (in use): 3');
  assert.ok(lines.some((line) => line.trim().startsWith('- this: when: staging · outcome: service healthy · interchangeable with another live branch (same outcome)')), lines.join('\n'));
  const alt = lines.find((line) => line.trim().startsWith(`- ${b.id}:`));
  assert.ok(alt.includes('interchangeable with this (same outcome)'), alt);
  assert.ok(alt.includes('title: deploy production'), alt);
  const other = lines.find((line) => line.trim().startsWith(`- ${c.id}:`));
  assert.ok(!other.includes('interchangeable'), other);
  assert.deepEqual(procedureBranchContext(store, entryA, { scopeKeys: [scopes.workspace] }), ctx, 'store-backed helper equals the pure helper for the same scope');
  assert.equal(branchContextFromForest(forest, { id: 'x', class: 'boundary', goal: 'Deploy service' }), null, 'only procedures have a branch context');
  assert.equal(branchContextFromForest(forest, { id: 'x', class: 'procedure', goal: '   ' }), null, 'no goal means no tree to point at');
});

test('branch context for an archived procedure reports the remaining live sibling as "other" and never lists the archived one', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = procedure(store, scopes, { title: 'deploy staging', goal: 'Deploy service', when: 'staging', outcome: 'service healthy' });
  const b = procedure(store, scopes, { title: 'deploy production', goal: 'Deploy service', when: 'production', outcome: 'service healthy' });
  store.archive(b.id, true, { actor: 'panel', reason: 'retired' });
  const forest = readProcedureForest(store.db);
  const ctxA = procedureBranchContext(store, store.get(a.id).entry, { scopeKeys: [scopes.workspace] });
  assert.equal(ctxA.branches.length, 1);
  assert.deepEqual(formatProcedureBranchLines(ctxA), ['branches under this goal (in use): this is the only live branch', '  - this: when: staging · outcome: service healthy']);
  assert.ok(ctxA.interchangeableOutcome === null, 'an archived alternative is not offered as interchangeable');
  const archivedB = store.get(b.id).entry;
  assert.notEqual(archivedB.archivedAt, null);
  const ctxB = branchContextFromForest(forest, archivedB);
  assert.equal(ctxB.entryListed, false);
  assert.deepEqual(ctxB.branches.map((branch) => branch.id), [a.id]);
  const lines = formatProcedureBranchLines(ctxB);
  assert.equal(lines[0], 'other live branches under the same goal (in use): 1');
  assert.ok(lines.some((line) => line.trim().startsWith(`- ${a.id}: when: staging · outcome: service healthy`) && !line.includes('interchangeable')), lines.join('\n'));
  assert.ok(lines[lines.length - 1].includes('not among the live branches now: archived, soft-deleted or closed'));
});

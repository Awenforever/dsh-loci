import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { resolveScopes, selectScope } from '../../src/host/scope.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 68 — the procedure tree's recall hint. `loci_get` already lists the full live branch block (8.6.24); recall
 * itself now adds one compact line beside each listed procedure that has live siblings under the same normalized goal,
 * so a model choosing a route sees that alternatives exist without opening every candidate. The hint is present-time
 * only (`asOf` recall stays bare), disappears when no alternative is live, and never appears for non-procedures.
 */
async function recallText(store, home, args) {
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const recall = defs.find((d) => d.name === 'loci_recall');
  const exec = { agent: { session: { id: 'session-recall-branches', header: { cwd: home } } }, signal: { aborted: false } };
  const value = await recall.execute(args, exec);
  return { value, text: recall.output.render({}, value).map((block) => block.text).join('\n') };
}

function seed(store, scopes) {
  const fields = workspaceFields(scopes);
  const mk = (title, when, outcome, goal = 'rollout the release') => store.write({
    ...fields, class: 'procedure', title, body: `branchhint fixture body for ${title}`, goal, whenCondition: when, outcomeKey: outcome,
    steps: ['one', 'two'], verifyCmd: 'node --check example.js', evidence: { quote: 'observed in a test' }, trustSource: 'tool', status: 'active',
  }).entry;
  return {
    a: mk('staging rollout', 'staging', 'service healthy'),
    b: mk('production rollout', 'production', 'Service Healthy'),
    c: mk('canary rollout', 'canary', 'canary metrics green'),
    d: mk('solo maintenance', 'monthly', 'maintenance done', 'rotate the logs'),
    boundary: store.write({ ...fields, class: 'boundary', title: 'branchhint boundary rule', body: 'A boundary for the branchhint fixture.', whenCondition: 'branchhint must stay a rule', strength: 'hard', evidence: { quote: 'observed' }, trustSource: 'tool', status: 'active' }).entry,
  };
}

test('loci_recall adds one branch hint per listed procedure with live siblings, and none for a solo procedure or a boundary', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const { a, b, c, d } = seed(store, scopes);
  const { value, text } = await recallText(store, home, { query: 'branchhint', detail: 'full', limit: 10 });
  const blockOf = (textValue, id) => {
    const start = textValue.indexOf(`  ${id} ·`);
    assert.ok(start >= 0, `entry ${id} is listed`);
    const rest = textValue.slice(start);
    const next = rest.slice(1).search(/\n  m_[A-Za-z0-9]+ · /);
    return next < 0 ? rest : rest.slice(0, next + 1);
  };
  const aBlock = blockOf(text, a.id);
  assert.ok(aBlock.includes(`branches: 3 live under this goal · 1 interchangeable with this · loci_get ${a.id} lists them`), aBlock);
  const cBlock = blockOf(text, c.id);
  assert.ok(cBlock.includes(`branches: 3 live under this goal · no interchangeable alternative · loci_get ${c.id} lists them`), cBlock);
  const dBlock = blockOf(text, d.id);
  assert.equal(dBlock.includes('branches:'), false, 'a procedure alone under its goal gets no hint');
  assert.equal(text.split('\n').filter((line) => line.includes('branches: ')).length, 3, 'one hint line for each of the three procedures under the shared goal');
  // The boundary is not a procedure and never gets a branch hint.
  const boundaryLine = text.split('\n').find((line) => line.includes('branchhint boundary rule')) ?? '';
  assert.equal(boundaryLine.includes('branches:'), false);

  // Archiving one alternative: the staging procedure still has one other live route, but no interchangeable one.
  store.archive(b.id, true, { actor: 'panel', reason: 'retired route' });
  const afterOne = (await recallText(store, home, { query: 'branchhint', detail: 'full', limit: 10 })).text;
  assert.equal(afterOne.includes('branches: 2 live under this goal · no interchangeable alternative · loci_get'), true, afterOne);
  assert.equal(afterOne.includes(b.id), false, 'the archived procedure is not recalled and does not count');

  // Archiving both alternatives leaves a single live branch: the hint disappears entirely.
  store.archive(c.id, true, { actor: 'panel', reason: 'retired route' });
  const afterBoth = (await recallText(store, home, { query: 'branchhint', detail: 'full', limit: 10 })).text;
  assert.equal(afterBoth.includes('branches: '), false, 'no live alternative means no hint line');
  assert.ok(afterBoth.includes(a.title), 'the remaining procedure is still recalled');

  // Historical recall (asOf) never carries present-day branch hints.
  store.archive(b.id, false, { actor: 'panel' });
  store.archive(c.id, false, { actor: 'panel' });
  const asOfText = (await recallText(store, home, { query: 'branchhint', detail: 'full', limit: 10, asOf: new Date().toISOString() })).text;
  assert.equal(asOfText.includes('branches: '), false, 'an as-of recall stays in its own instant');
  assert.ok(asOfText.includes(a.title));
  // The returned value carries the context only for procedures; the rendered text is the contract above.
  const groups = value.groups ?? {};
  const procedures = Array.isArray(groups.procedure) ? groups.procedure : [];
  assert.ok(procedures.length >= 3);
  assert.ok(procedures.every((entry) => entry.procedureBranches === undefined || entry.class === 'procedure'));
});

/**
 * Round 75 — a scoped recall must still count every live branch the caller can read, exactly the list the pointed-to
 * `loci_get` renders. Counting with the narrowed scope made a session-scoped recall say "2 live" while `loci_get`
 * printed 3 (independent review `reviewer-r75`, finding 2).
 */
test('a scoped loci_recall counts the same live branches loci_get lists for the same procedure', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const callerScopes = resolveScopes({ sessionId: 'session-recall-branches', cwd: home });
  const sessionFields = selectScope(callerScopes, 'session');
  const wf = workspaceFields(scopes);
  const write = (title, fields) => store.write({
    scope: fields.scope, scopeKey: fields.key ?? fields.scopeKey, scopeLabel: fields.label ?? fields.scopeLabel,
    class: 'procedure', title, body: `scopehint fixture body for ${title}`, goal: 'scoped branch hint goal',
    whenCondition: `when ${title}`, outcomeKey: `outcome ${title}`, steps: ['one'], verifyCmd: 'node --check example.js',
    evidence: { quote: 'observed in a test' }, trustSource: 'tool', status: 'active',
  }).entry;
  const a = write('scopehint session first', sessionFields);
  const a2 = write('scopehint session second', sessionFields);
  const b = write('scopehint workspace route', wf);

  const { value, text } = await recallText(store, home, { query: 'scopehint', scope: 'session', detail: 'full', limit: 10 });
  assert.ok(text.includes(a.title) && text.includes(a2.title), 'the session-scoped recall lists the session procedures');
  assert.equal(text.includes(b.title), false, 'the workspace procedure is outside the session-scoped recall');
  // ... yet the hint counts all three readable live branches, which is what loci_get prints for the same procedure.
  assert.ok(text.includes(`branches: 3 live under this goal · no interchangeable alternative · loci_get ${a.id} lists them`), text);
  assert.ok(text.includes(`branches: 3 live under this goal · no interchangeable alternative · loci_get ${a2.id} lists them`), text);
  const listed = value.groups.procedure.find((entry) => entry.id === a.id);
  assert.equal(listed.procedureBranches.branches.length, 3, 'the returned context carries the same three readable branches');

  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const get = defs.find((d) => d.name === 'loci_get');
  const exec = { agent: { session: { id: 'session-recall-branches', header: { cwd: home } } }, signal: { aborted: false } };
  const got = await get.execute({ id: a.id }, exec);
  const getText = get.output.render({}, got).map((block) => block.text).join('\n');
  assert.ok(getText.includes('branches under this goal (in use): 3'), getText);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore } from '../helpers.mjs';
import { readScopeKeys, resolveScopes } from '../../src/host/scope.js';

/**
 * A conversation reads what the sessions it spawned recorded.
 *
 * A sub-agent's memory is written under `session:<child>`, and the old read set was the reader's own session key plus workspace/project/
 * global — so the parent could not recall what the agent it launched had just learned. The session log says who spawned whom; the decision
 * here is that the relation also governs reading.
 */

test('the session level includes the descendants a resolver returned', () => {
  const scopes = resolveScopes({ sessionId: 'parent-1', cwd: undefined, sessionIds: ['child-a', 'child-b'] });
  const keys = readScopeKeys(scopes, { includeGlobal: true });
  assert.ok(keys.includes('session:parent-1'), 'own session is readable');
  assert.ok(keys.includes('session:child-a') && keys.includes('session:child-b'), 'and so are the spawned sessions');
  // No duplicates even when the resolver repeats the parent.
  const withSelf = readScopeKeys(resolveScopes({ sessionId: 'parent-1', sessionIds: ['parent-1', 'child-a'] }));
  assert.equal(withSelf.filter((key) => key === 'session:parent-1').length, 1, 'the own key appears once');
});

test('a memory written by the child is visible to the parent, and not the other way round', async (t) => {
  const p = openTestStore(t);
  const parent = 'session:parent-1';
  const child = 'session:child-a';
  p.store.write({
    scope: 'session',
    scopeKey: child,
    scopeLabel: 'child',
    class: 'episode',
    trustSource: 'user',
    title: '子会话记下的一条',
    body: '子会话记下的一条正文',
    situation: 'a',
    attempt: 'b',
    outcome: 'c',
    next: 'd',
    evidence: '子会话记下的一条正文',
  });

  const parentScopes = resolveScopes({ sessionId: 'parent-1', sessionIds: ['child-a'] });
  const parentOnly = resolveScopes({ sessionId: 'parent-1' });
  assert.equal(p.store.stats({ scopeKeys: readScopeKeys(parentScopes) }).heads, 1, 'the parent sees the child entry');
  assert.equal(p.store.stats({ scopeKeys: readScopeKeys(parentOnly) }).heads, 0, 'without the child in its level it does not');
  assert.equal(
    p.store.stats({ scopeKeys: readScopeKeys(resolveScopes({ sessionId: 'child-a' })) }).heads,
    1,
    'and the child sees its own',
  );
});

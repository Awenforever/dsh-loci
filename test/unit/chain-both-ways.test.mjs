import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveChain } from '../../src/host/provenance.js';
import { readScopeKeys, resolveScopes } from '../../src/host/scope.js';

/**
 * The two halves of "the chain is the chain": what a write records, and what a reader may see.
 *
 * A sub-agent's session is a child of the conversation that spawned it, so the stored path has to name that conversation before the leaf —
 * and the read level has to work in both directions: a parent reads what it spawned, and a child reads what spawned it.
 */

test('the written path records ancestor sessions before the leaf', () => {
  const { chain, path } = resolveChain({
    sessionId: 'child-1',
    sessionTitle: 'child title',
    workspaceKey: 'workspace:w',
    workspaceLabel: 'w',
    parentSessions: ['grandparent', 'parent'],
  });
  const ids = chain.map((node) => node.id);
  const leaf = ids[ids.length - 1];
  assert.equal(leaf, 'session:child-1', 'the leaf is still the session that wrote');
  assert.deepEqual(ids.slice(-3), ['session:grandparent', 'session:parent', 'session:child-1'], 'ancestors sit between the workspace and the leaf');
  assert.match(path, /session:grandparent\/session:parent\/session:child-1\/$/, 'and the path text carries them (stored paths end with a separator)');
  assert.equal(chain.filter((node) => node.kind === 'session').length, 3, 'three session nodes');
});

test('no ancestors means the same flat path as before', () => {
  const { path } = resolveChain({ sessionId: 'solo', workspaceKey: 'workspace:w', workspaceLabel: 'w' });
  assert.match(path, /workspace:w\/session:solo\/$/, 'nothing invented when the log has no parent');
});

test('a child reads its parent, and the parent reads the child', () => {
  const childView = resolveScopes({ sessionId: 'child-1', sessionIds: ['parent-1'] });
  assert.ok(readScopeKeys(childView).includes('session:parent-1'), 'child reads parent');

  const parentView = resolveScopes({ sessionId: 'parent-1', sessionIds: ['child-1'] });
  assert.ok(readScopeKeys(parentView).includes('session:child-1'), 'parent reads child');
});

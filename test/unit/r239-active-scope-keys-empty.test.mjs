import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { effectiveConfig } from '../../src/host/config.js';

/**
 * Round 239 (8.6.188) — an active conversation recorded with an explicit empty scopeKeys list is closed.
 *
 * Observed on the 8.6.187 source: `Store.activeScopeKeys()` returned `active.scopeKeys` only when its length was
 * greater than zero; an explicit `[]` fell through to the newest request_stat row or, when there was none, to
 * `allScopeKeys()` (the whole store). That widens an empty read set into every stored scope. `store.stats` and
 * `buildKnowledge` already answer zero for an explicit empty key list, so surfaces without a session
 * (`/api/loci/stats`, `/api/loci/knowledge`) showed whole-store counts after such a conversation record.
 */

function mount(store) {
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? {
            fetch: {
              register: ({ path, fetch }) => {
                routes.set(path, fetch);
                return () => routes.delete(path);
              },
            },
          }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: {}, config: effectiveConfig({}), log: undefined, updates: undefined, version: '2.5.0' });
  return async (path) => {
    const handler = routes.get(path.split('?')[0]);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}`));
    return response.json();
  };
}

const episode = (fields, title) => ({
  ...fields,
  class: 'episode',
  title,
  body: `${title} body`,
  evidence: `evidence for ${title}`,
  trustSource: 'user',
  status: 'active',
});

test('activeScopeKeys keeps an explicit empty scope list closed (no fallback to request_stat or all scopes)', async (t) => {
  const { store, scopes } = openTestStore(t);
  store.write(episode(workspaceFields(scopes), 'workspace entry'));
  // Control: with no active conversation, the store-wide fallback is unchanged.
  assert.ok(store.activeScopeKeys().length > 0, 'no active conversation: existing fallback still returns keys');
  const get = mount(store);
  const before = await get('/api/loci/stats');
  assert.equal(before.heads, 1, 'stats without an active conversation sees the stored entry');

  store.noteActiveConversation({ sessionId: 'session-empty', scopeKey: scopes.workspace, scopeKeys: [], cwd: scopes.cwd });
  assert.deepEqual(store.activeScopeKeys(), [], 'explicit [] must stay closed, not fall back to all scopes');
  const stats = store.stats({ scopeKeys: store.activeScopeKeys() });
  assert.equal(stats.heads, 0, 'stats over the closed key list answers nothing');
  const after = await get('/api/loci/stats');
  assert.equal(after.heads, 0, 'the stats route without a session follows the closed active scope set');

  store.noteActiveConversation({ sessionId: 'session-read', scopeKey: scopes.workspace, scopeKeys: [scopes.workspace], cwd: scopes.cwd });
  assert.deepEqual(store.activeScopeKeys(), [scopes.workspace], 'a non-empty recorded read set is still returned');
  const scoped = await get('/api/loci/stats');
  assert.equal(scoped.heads, 1, 'the stats route follows the non-empty recorded read set again');
});

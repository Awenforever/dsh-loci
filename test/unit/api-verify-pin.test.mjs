import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 86 (8.6.44) — `POST /api/loci/verify`: pin/unpin work on the current revision without writing a new one, and
 * any status other than pin/unpin gets a readable 400. Before this the fallback branch called `store.setTrust(...)`, a
 * method the Store does not have: the route() wrapper caught the error and returned an accidental 400 whose message was
 * the internal `store.setTrust is not a function` (reviewer-r87 N3 corrected the earlier "TypeError (500)" note).
 */
function mount(store) {
  const routes = new Map();
  const ctx = { get: (name) => (name === 'connection' ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } } : undefined) };
  registerApiRoutes(ctx, { store, paths: {}, config: effectiveConfig({}), log: undefined, updates: undefined, version: '8.6.44' });
  const call = async (path, init) => {
    const handler = routes.get(path);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}`, init));
    return { status: response.status, body: await response.json() };
  };
  return {
    get: (path) => call(path),
    post: (path, value) => call(path, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }),
  };
}

test('R86: POST /api/loci/verify pins and unpins without a new revision and rejects any other status with a readable 400', async (t) => {
  const { store, scopes } = openTestStore(t);
  const entry = store.write({ ...workspaceFields(scopes), class: 'episode', trustSource: 'tool', title: 'pin route rule', body: 'Body for the pin route test.' }).entry;
  const api = mount(store);
  const missing = await api.post('/api/loci/verify', {});
  assert.equal(missing.status, 400);
  assert.match(missing.body.error, /id is required/);
  const pinned = await api.post('/api/loci/verify', { id: entry.id, status: 'pin' });
  assert.equal(pinned.status, 200);
  assert.equal(pinned.body.entry.id, entry.id);
  assert.equal(pinned.body.entry.pinned, true);
  assert.equal(pinned.body.entry.revision, 1, 'pinning writes no revision');
  const unpinned = await api.post('/api/loci/verify', { id: entry.id, status: 'unpin' });
  assert.equal(unpinned.status, 200);
  assert.equal(unpinned.body.entry.pinned, false);
  assert.equal(store.get(entry.id).entry.revision, 1);
  // The old dead branch: status other than pin/unpin used to reach store.setTrust (not a function).
  for (const status of ['active', 'verified', 'trusted', undefined]) {
    const weird = await api.post('/api/loci/verify', { id: entry.id, status });
    assert.equal(weird.status, 400, `status ${JSON.stringify(status)} must be a 400, not a crash`);
    assert.deepEqual(weird.body, { error: 'status must be pin or unpin' });
  }
  assert.equal(store.get(entry.id).entry.pinned, false);
  assert.equal(store.get(entry.id).entry.revision, 1);
});

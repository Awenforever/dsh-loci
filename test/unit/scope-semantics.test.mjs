import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { createTools } from '../../src/host/tools/tools.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Boundary semantics that a scope-resolution mistake could silently invert.
 *
 * Three defects share one root: something that should have failed closed fell back to
 * "everything". The preview route asked `resolveScopes` for fields it does not return, the
 * panel asked for a scope it could not resolve, and `stats` treated an empty key list as a
 * request for the whole database.
 */

// 1. The route read fields that do not exist.

test('the preview route answers when a caller supplies a cwd', async (t) => {
  const { store, home } = openTestStore(t);
  const config = effectiveConfig({});
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => (routes.set(path, fetch), () => routes.delete(path)) } }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: store.paths, config, log: undefined, updates: undefined, version: '2.10.1' });

  const handler = routes.get('/api/loci/preview');
  assert.ok(handler, 'the preview route must be mounted');

  // Before the fix this threw "Cannot read properties of undefined (reading 'length')":
  // `resolveScopes` returns `{session, workspace, project, global, labels, ...}`, and the
  // route read `resolved.readKeys`, which is undefined.
  const scoped = await handler(new Request(`http://local/api/loci/preview?cwd=${encodeURIComponent(home)}`));
  assert.equal(scoped.status, 200, 'a scoped preview must render');

  const unscoped = await handler(new Request('http://local/api/loci/preview'));
  assert.equal(unscoped.status, 200, 'the whole-store preview must keep working');
});

test('the knowledge route answers when a caller supplies a cwd', async (t) => {
  const { store, home } = openTestStore(t);
  const config = effectiveConfig({});
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => (routes.set(path, fetch), () => routes.delete(path)) } }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: store.paths, config, log: undefined, updates: undefined, version: '2.10.1' });
  const handler = routes.get('/api/loci/knowledge');
  const scoped = await handler(new Request(`http://local/api/loci/knowledge?cwd=${encodeURIComponent(home)}&limit=4`));
  assert.equal(scoped.status, 200);
});

test('stats and knowledge follow the session the UI names, not whichever concurrent session assembled last', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  store.write({ ...workspaceFields(scopes), class: 'boundary', trustSource: 'user', title: 'this conversation only', body: '只在当前会话可见。' });
  // Another concurrent session (e.g. an agent in a different workspace) assembled a prompt last.
  store.noteActiveConversation({
    sessionId: 'session-other',
    scopeKey: 'workspace:other',
    scopeKeys: ['session:session-other', 'workspace:other', 'project:other', 'global:'],
    cwd: 'C:/other',
  });
  const config = effectiveConfig({});
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => (routes.set(path, fetch), () => routes.delete(path)) } }
        : undefined,
  };
  registerApiRoutes(ctx, {
    store,
    paths: store.paths,
    config,
    log: undefined,
    updates: undefined,
    version: '8.4.2',
    sessionCwd: (id) => (id === 'session-view' ? home : id === 'session-other' ? 'C:/other' : undefined),
  });
  const stats = await routes.get('/api/loci/stats')(new Request('http://local/api/loci/stats?session=session-view'));
  assert.equal(stats.status, 200);
  assert.equal((await stats.json()).heads, 1, 'the card shows the read set of the session in the main view');
  const knowledge = await routes.get('/api/loci/knowledge')(new Request('http://local/api/loci/knowledge?session=session-view&limit=4'));
  assert.equal(knowledge.status, 200);
  const items = (await knowledge.json()).items;
  assert.equal(items.length, 1);
  assert.equal(items[0].title, 'this conversation only');
  // Without an explicit session the legacy fallback still describes the last assembled conversation.
  const fallback = await (await routes.get('/api/loci/stats')(new Request('http://local/api/loci/stats'))).json();
  assert.equal(fallback.heads, 0);
});

test('the scope route reads and writes the explicitly named session, not the last active one', async (t) => {
  const { store, home } = openTestStore(t);
  store.noteActiveConversation({
    sessionId: 'session-other',
    scopeKey: 'workspace:other',
    scopeKeys: ['session:session-other', 'workspace:other', 'global:'],
    cwd: 'C:/other',
  });
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => (routes.set(path, fetch), () => routes.delete(path)) } }
        : undefined,
  };
  registerApiRoutes(ctx, {
    store,
    paths: store.paths,
    config: effectiveConfig({}),
    log: undefined,
    updates: undefined,
    version: '8.4.2',
    sessionCwd: (id) => (id === 'session-view' ? home : id === 'session-other' ? 'C:/other' : undefined),
  });
  const handler = routes.get('/api/loci/scope');
  const get = await handler(new Request('http://local/api/loci/scope?session=session-view'));
  assert.equal(get.status, 200);
  const viewed = await get.json();
  assert.equal(viewed.sessionId, 'session-view');
  assert.equal(viewed.directoryKnown, true, 'the named session resolves its own cwd');
  assert.notEqual(viewed.sessionId, 'session-other');
  // POST (query form) stores the choice against session-view, not the last active session-other.
  const post = await handler(
    new Request('http://local/api/loci/scope?session=session-view', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ mode: 'workspace' }),
    }),
  );
  assert.equal(post.status, 200);
  const saved = await post.json();
  assert.equal(saved.sessionId, 'session-view');
  assert.equal(saved.override, 'workspace');
  assert.equal(store.getSessionScope('session-view'), 'workspace');
  assert.equal(store.getSessionScope('session-other'), undefined, 'a concurrent session keeps its own boundary');
  // POST (body form) is accepted too.
  const postBody = await handler(
    new Request('http://local/api/loci/scope', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId: 'session-view', mode: 'auto' }),
    }),
  );
  assert.equal(postBody.status, 200);
  assert.equal((await postBody.json()).override, null);
});

// 2. An empty key list is not "the whole store".

test('an explicit empty scope set answers nothing, not everything', (t) => {
  const { store, scopes } = openTestStore(t);
  store.write({ ...workspaceFields(scopes), class: 'episode', trustSource: 'user', title: '一条事实', body: '正文。' });

  // Omitted = an admin question about the whole database.
  assert.equal(store.stats().heads, 1);
  assert.equal(store.usageReport().length, 1);
  // `[]` = somebody asked for a scope and resolved no keys. That must be empty; treating
  // it as a wildcard turns a scope bug into a confident cross-project answer.
  assert.equal(store.stats({ scopeKeys: [] }).heads, 0);
  assert.equal(store.usageReport({ scopeKeys: [] }).length, 0);
  // And a real key still works.
  assert.equal(store.stats({ scopeKeys: [scopes.workspace] }).heads, 1);
});

// 3. Every id-addressed write op respects the read set, not just get/forget.

test('a foreign id cannot be revised, merged or contested through the tools', async (t) => {
  // The guard lives on the mutation path. It used to live on `loci_write`; when that tool was deleted the guard went
  // with it and `loci_revise` accepted any id at all for one commit. The read path (`loci_get`) kept its check
  // throughout, which is exactly the inversion that lets a gap like this survive review: one path looks protected, so
  // the other is assumed to be.
  const { store, scopes, home } = openTestStore(t);
  const foreign = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    title: '另一个项目的约定',
    body: '不该被本会话改动。',
  });
  const tools = createTools({ store, config: () => effectiveConfig({}), log: undefined });
  const revise = tools.find((tool) => tool.name === 'loci_revise');

  const elsewhere = mkdtempSync(join(tmpdir(), 'loci-foreign-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  const exec = fakeExec('session-other', elsewhere);
  assert.notEqual(elsewhere, home);

  for (const action of ['compress', 'prune', 'modify', 'delete', 'strengthen', 'keep', 'contest', 'merge']) {
    await assert.rejects(
      () => revise.execute({ action, id: foreign.entry.id, content: '改写', evidence: 'e', target: [foreign.entry.id] }, exec),
      /not in this session's scope/,
      `${action} must refuse a foreign id`,
    );
  }

  // Nothing changed: still verified, still the same text.
  const after = store.get(foreign.entry.id).entry;
  assert.equal(after.status, 'active');
  assert.equal(after.body, '不该被本会话改动。');
});
// 4. A missing cwd must not borrow the Host process directory.

test('a session with no cwd gets an unresolved scope, not the process directory', async () => {
  const { resolveScopes } = await import('../../src/host/scope.js');
  const anonymous = resolveScopes({ sessionId: 'no-cwd' });
  const fromProcess = resolveScopes({ sessionId: 'no-cwd', cwd: process.cwd() });

  // Before the fix both were identical: the missing cwd fell back to `process.cwd()`, so
  // every cwd-less session and every panel request shared one key — keyed to wherever the
  // Host happened to be installed. That is a silent cross-project bucket.
  assert.equal(anonymous.workspace, 'workspace:unresolved');
  assert.equal(anonymous.project, 'project:unresolved');
  assert.equal(anonymous.cwd, undefined);
  assert.equal(anonymous.labels.workspace, 'unresolved workspace');
  assert.notEqual(anonymous.workspace, fromProcess.workspace, 'an unresolved scope must not collide with the process directory');
  // And an explicit cwd still resolves normally.
  assert.notEqual(fromProcess.workspace, 'workspace:unresolved');
});

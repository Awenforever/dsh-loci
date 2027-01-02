import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { fakeExec, openTestStore } from '../helpers.mjs';

/**
 * Round 313 (8.6.258) — hitWorkspaces counts workspaces, not the entry's own non-workspace scope key.
 *
 * Observed on the 8.6.257 source (temporary Store probe): hitWorkspaces added the entry's own scope_key to the
 * workspace set whenever it was neither '' nor the literal 'global'. The other scope kinds carry their own keys
 * (`project:<hash>`, `session:<id>`, and `global:` with the colon, which never equals 'global'):
 *  - a project-scoped entry used by ONE workspace reported {sessions:1, workspaces:2, projectScoped:false,
 *    recommendGlobal:true} (the hit's `workspace:x` plus its own `project:y`), and two sessions in that same workspace
 *    kept workspaces 2 / recommendGlobal true;
 *  - a session-scoped entry used by one workspace reported workspaces 2 / recommendGlobal true;
 *  - a global-scoped entry counted 'global:' as an extra workspace (one hit -> workspaces 2, two hits -> 3);
 *  - the stored graduation proposal for the project-scoped entry embedded that inflated span (workspaces 3 after
 *    two workspaces' hits, and recommendGlobal true after one).
 * The workspace-scoped control was correct: own `workspace:<hash>` counts as a place the entry belongs (the
 * session-directory contract), so 0 hits -> 1 workspace, one workspace's hits -> 1, a second workspace -> 2.
 *
 * Fix (comments note 8.6.258 / round 313; only src/host/store/store.js changed): add the entry's own scope_key to
 * the workspace set only when `scope === 'workspace'` and the key starts with 'workspace:'. No schema/threshold/
 * weight/tool-rule/tool-schema/storage-format or live-config change.
 */
const FIELDS = { class: 'episode', trustSource: 'user', status: 'active' };

function write(store, scopes, scopeKind, title) {
  return store.write({
    ...FIELDS,
    scope: scopeKind,
    scopeKey: scopes[scopeKind],
    scopeLabel: scopes.labels[scopeKind],
    title,
    body: `${title} body`,
    evidence: { quote: `${title} quote` },
  }).entry;
}

test('r313: a project-scoped entry used by one workspace is one workspace (not two), and recommendGlobal waits for a second workspace', (t) => {
  const { store, scopes, home } = openTestStore(t);
  const entry = write(store, scopes, 'project', 'r313 project rule');
  assert.equal(entry.scope, 'project');
  assert.ok(entry.scopeKey.startsWith('project:'));
  store.recordHit(entry.id, { sessionId: 'r313-pj-1', workspace: scopes.workspace });
  let span = store.hitWorkspaces(entry.id);
  assert.deepEqual(span, { sessions: 1, workspaces: 1, projectScoped: true, recommendGlobal: false }, 'one workspace use is one workspace');
  store.recordHit(entry.id, { sessionId: 'r313-pj-2', workspace: scopes.workspace });
  span = store.hitWorkspaces(entry.id);
  assert.deepEqual(span, { sessions: 2, workspaces: 1, projectScoped: true, recommendGlobal: false }, 'two sessions in the same workspace are still one workspace');
  store.recordHit(entry.id, { sessionId: 'r313-pj-3', workspace: 'workspace:r313-elsewhere' });
  span = store.hitWorkspaces(entry.id);
  assert.deepEqual(span, { sessions: 3, workspaces: 2, projectScoped: false, recommendGlobal: true }, 'a second independent workspace is the evidence for global');

  // The stored proposal carries the measured span, and the tool reply renders the same numbers.
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const graduate = defs.find((definition) => definition.name === 'loci_graduate');
  const exec = fakeExec('session-r313', home);
  return graduate.execute({ id: entry.id, text: 'r313 proposed line', why: 'r313 evidence' }, exec).then((value) => {
    assert.deepEqual(value.span, { sessions: 3, workspaces: 2, projectScoped: false, recommendGlobal: true });
    const rendered = graduate.output.render({}, value)[0].text;
    assert.ok(rendered.includes('evidence: 3 session(s) across 2 workspace(s)'), rendered);
    assert.ok(rendered.includes('this entry also looks global by the same evidence'), rendered);
  });
});

test('r313: a project-scoped entry with one workspace use does not render the global recommendation', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const entry = write(store, scopes, 'project', 'r313 project one workspace');
  store.recordHit(entry.id, { sessionId: 'r313-pj-a', workspace: scopes.workspace });
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const graduate = defs.find((definition) => definition.name === 'loci_graduate');
  const value = await graduate.execute({ id: entry.id, text: 'r313 proposed line', why: 'r313 evidence' }, fakeExec('session-r313', home));
  assert.deepEqual(value.span, { sessions: 1, workspaces: 1, projectScoped: true, recommendGlobal: false });
  const rendered = graduate.output.render({}, value)[0].text;
  assert.ok(rendered.includes('evidence: 1 session(s) across 1 workspace(s)'), rendered);
  assert.equal(rendered.includes('also looks global'), false, 'one workspace is not evidence of a global rule:\n' + rendered);
});

test('r313: session- and global-scoped entries do not count their own key as a workspace, while a workspace-scoped entry keeps its own workspace', (t) => {
  const { store, scopes } = openTestStore(t);
  const sessionEntry = write(store, scopes, 'session', 'r313 session rule');
  assert.equal(sessionEntry.scope, 'session');
  assert.ok(sessionEntry.scopeKey.startsWith('session:'));
  store.recordHit(sessionEntry.id, { sessionId: 'r313-se-1', workspace: scopes.workspace });
  assert.deepEqual(store.hitWorkspaces(sessionEntry.id), { sessions: 1, workspaces: 1, projectScoped: true, recommendGlobal: false });
  store.recordHit(sessionEntry.id, { sessionId: 'r313-se-2', workspace: 'workspace:r313-elsewhere' });
  assert.deepEqual(store.hitWorkspaces(sessionEntry.id), { sessions: 2, workspaces: 2, projectScoped: false, recommendGlobal: true });

  const globalEntry = write(store, scopes, 'global', 'r313 global rule');
  assert.equal(globalEntry.scopeKey, 'global:');
  store.recordHit(globalEntry.id, { sessionId: 'r313-gl-1', workspace: scopes.workspace });
  assert.deepEqual(store.hitWorkspaces(globalEntry.id), { sessions: 1, workspaces: 1, projectScoped: true, recommendGlobal: false }, 'global: is not a workspace');
  store.recordHit(globalEntry.id, { sessionId: 'r313-gl-2', workspace: 'workspace:r313-elsewhere' });
  assert.deepEqual(store.hitWorkspaces(globalEntry.id), { sessions: 2, workspaces: 2, projectScoped: false, recommendGlobal: false }, 'already global: never recommended again');

  const wsEntry = write(store, scopes, 'workspace', 'r313 workspace rule');
  assert.deepEqual(store.hitWorkspaces(wsEntry.id), { sessions: 0, workspaces: 1, projectScoped: true, recommendGlobal: false }, 'a workspace-scoped entry belongs to its own workspace before any hit');
  store.recordHit(wsEntry.id, { sessionId: 'r313-ws-1', workspace: scopes.workspace });
  assert.deepEqual(store.hitWorkspaces(wsEntry.id), { sessions: 1, workspaces: 1, projectScoped: true, recommendGlobal: false }, 'its own key and the hit key are the same workspace');
  store.recordHit(wsEntry.id, { sessionId: 'r313-ws-2', workspace: 'workspace:r313-elsewhere' });
  assert.deepEqual(store.hitWorkspaces(wsEntry.id), { sessions: 2, workspaces: 2, projectScoped: false, recommendGlobal: true });
});

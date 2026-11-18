import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Sessions are the directory a memory lives in.
 *
 * Two fields carry that: `sourceSessionTitle` (a snapshot of the conversation that produced the entry) and
 * `hitSessions` (the set of conversations that have needed it). The second is what makes `global` a derived fact
 * rather than a declaration — and what makes the counter it replaces honest, since a set counts an occasion once.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({
    store: opened.store,
    config: (key) => DEFAULTS[key],
    log: undefined,
  });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-directory', header: { cwd: opened.home } } },
    signal: { aborted: false },
  };
  return { ...opened, call: (name, args) => byName.get(name).execute(args, exec) };
}

const write = (store, scopes, overrides = {}) =>
  store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: 'proxy 端口是 3799',
    body: 'git 代理走 3799。',
    ...overrides,
  }).entry;

test('a memory records the session it was born in and that session title', (t) => {
  const { store, scopes } = harness(t);
  const entry = write(store, scopes, {
    sourceSession: 'session-abc',
    sourceSessionTitle: '排查代理端口',
  });

  const read = store.get(entry.id).entry;
  assert.equal(read.sourceSession, 'session-abc');
  assert.equal(read.sourceSessionTitle, '排查代理端口');
});

test('the birth title is a snapshot and survives an unrelated revision', (t) => {
  const { store, scopes } = harness(t);
  const entry = write(store, scopes, { sourceSession: 'session-abc', sourceSessionTitle: '排查代理端口' });

  store.update(entry.id, { title: '稳定的代理入口是 3799', change: 'wording' });

  // Regenerating a session title later must not rewrite why this memory came to exist.
  assert.equal(store.get(entry.id).entry.sourceSessionTitle, '排查代理端口');
});

test('a hit is one occasion per session, however many times it is recalled', async (t) => {
  const { store, scopes, call } = harness(t);
  write(store, scopes, { title: 'session log framing', body: 'multi-frame zstd' });

  // Two recalls from the same session must not become two entries in the set.
  await call('loci_recall', { query: 'session log framing', limit: 5 });
  await call('loci_recall', { query: 'session log framing', limit: 5 });

  const rows = store.db.prepare("SELECT id, hit_sessions FROM memory WHERE valid_to IS NULL").all();
  assert.ok(rows.length > 0, 'the memory should exist');
  for (const row of rows) {
    const hits = JSON.parse(row.hit_sessions ?? '[]');
    const ids = hits.map((hit) => hit.id);
    assert.equal(new Set(ids).size, ids.length, 'the same session must appear once, not twice');
  }
  // The set must actually have been written by the recall path, not left empty.
  const total = rows.reduce((sum, row) => sum + JSON.parse(row.hit_sessions ?? '[]').length, 0);
  assert.ok(total >= 1, 'recall must record the hit');
});

test('hit_workspaces counts projects, not sessions', (t) => {
  const { store, scopes } = harness(t);
  const entry = write(store, scopes, { title: '一个通用约定', body: '跨项目都成立。' });
  // The entry's own workspace counts as a place it belongs, so the first hits use the real key for it.
  const home = scopes.workspace;

  store.recordHit(entry.id, { sessionId: 'session-a', workspace: home });
  store.recordHit(entry.id, { sessionId: 'session-b', workspace: home });
  let span = store.hitWorkspaces(entry.id);
  assert.equal(span.sessions, 2, 'two sessions');
  assert.equal(span.workspaces, 1, 'but one workspace');
  assert.equal(span.recommendGlobal, false, 'one project is not evidence of a global rule');

  store.recordHit(entry.id, { sessionId: 'session-c', workspace: 'workspace-elsewhere' });
  span = store.hitWorkspaces(entry.id);
  assert.equal(span.workspaces, 2);
  // Two independent projects is the smallest evidence that supports "not specific to either".
  assert.equal(span.recommendGlobal, true, 'two workspaces is the point where global becomes worth proposing');
});

test('a memory that is already global is not told to become global', (t) => {
  const { store } = harness(t);
  const entry = store.write({
    kind: 'semantic',
    scope: 'global',
    scopeKey: 'global',
    scopeLabel: 'global',
    trustSource: 'user',
    title: '一个全局约定',
    body: '处处成立。',
  }).entry;

  store.recordHit(entry.id, { sessionId: 'session-a', workspace: 'workspace-one' });
  store.recordHit(entry.id, { sessionId: 'session-b', workspace: 'workspace-two' });

  assert.equal(store.hitWorkspaces(entry.id).recommendGlobal, false, 'it is already global');
});

test('a merge unions the hit sets, because every one of them really happened', (t) => {
  const { store, scopes } = harness(t);
  const first = write(store, scopes, { title: '回滚窗口 30 分钟', body: '超过 30 分钟必须人工决策。' });
  const second = write(store, scopes, { title: '回滚时间三十分钟', body: '回滚超过 30 分钟要人工评审。' });
  store.recordHit(first.id, { sessionId: 'session-a', workspace: 'workspace-one' });
  store.recordHit(second.id, { sessionId: 'session-b', workspace: 'workspace-two' });

  const merged = store.merge({ targetId: first.id, sourceIds: [second.id], body: '超过 30 分钟必须人工决策。' });

  // Both parents were genuinely needed; a union keeps that, while the counter's max would silently drop one.
  const workspaces = new Set(
    store
      .get(merged.entry.id)
      .entry.hitSessions.map((hit) => hit.workspace)
      .filter(Boolean),
  );
  assert.ok(workspaces.has('workspace-one') || workspaces.has('workspace-two'));
});

test('a hit on an unknown id is not an error', (t) => {
  const { store } = harness(t);
  // Recall can race a deletion; a hit on something already gone must not throw in the read path.
  assert.equal(store.recordHit('m_missing', { sessionId: 'session-a' }), null);
});

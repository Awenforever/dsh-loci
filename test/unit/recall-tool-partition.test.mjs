import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 47 — provenance-tree narrowing is model-visible.
 *
 * `search()` has long supported `within` (union of subtrees) and `excluding` (subtracted subtrees), but
 * `loci_recall`'s schema did not declare either argument while the handler already forwarded them. These tests
 * pin the public contract: the schema exposes both, the executor honours them end-to-end through the tool, and
 * the `from:` line prints the node ids those arguments accept.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const execFor = (sessionId) => ({
    agent: { session: { id: sessionId, header: { cwd: opened.home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  });
  const call = (name, args, sessionId) => byName.get(name).execute(args, execFor(sessionId));
  const text = (name, args, value) => byName.get(name).output.render(args, value).map((block) => block.text).join('\n');
  return { ...opened, byName, call, text };
}

async function seed(t) {
  const h = harness(t);
  const a = await h.call('loci_record', {
    class: 'episode', title: '缓存失效排查 甲', body: '缓存键没有带版本，清理后恢复。甲会话的记录。',
    situation: '发布后页面显示旧数据', attempt: '检查缓存键', outcome: '加上版本号后恢复', next: '缓存键带版本',
    evidence: 'tool/call 1', sessionTitle: '缓存排查甲',
  }, 'session-author-a');
  const b = await h.call('loci_record', {
    class: 'episode', title: '缓存预热经验 乙', body: '缓存预热在发布前执行，冷启动延迟下降。乙会话的记录。',
    situation: '冷启动慢', attempt: '发布前预热缓存', outcome: '冷启动延迟下降', next: '发布前预热缓存',
    evidence: 'tool/call 2', sessionTitle: '缓存排查乙',
  }, 'session-author-b');
  assert.equal(a.entry.nodeId, 'session:session-author-a');
  assert.equal(b.entry.nodeId, 'session:session-author-b');
  const workspaceId = a.entry.path.split('/').find((part) => part.startsWith('workspace:'));
  assert.ok(workspaceId, 'the written entry must carry a workspace node in its path');
  return { ...h, a, b, workspaceId, sessionA: a.entry.nodeId, sessionB: b.entry.nodeId };
}

const episodeIds = (value) => (value.groups?.episode ?? []).map((entry) => entry.id);

test('loci_recall schema declares within and excluding as node-id lists while staying closed to unknown arguments', async (t) => {
  const h = harness(t);
  const def = h.byName.get('loci_recall');
  for (const key of ['within', 'excluding']) {
    assert.equal(def.parameters.properties[key]?.type, 'array', `${key} must be a declared array argument`);
    assert.equal(def.parameters.properties[key]?.items?.type, 'string', `${key} items are node ids`);
    assert.match(def.parameters.properties[key]?.description ?? '', /within|excluding|node ids/i);
  }
  assert.equal(def.parameters.additionalProperties, false);
  assert.match(def.description, /within \/ excluding/);
  // argument-shape errors stay explicit rather than silently returning the unfiltered store
  await assert.rejects(() => h.call('loci_recall', { query: '缓存', within: 'session:session-author-a' }, 'session-reader'), /within must be an array of strings/);
  await assert.rejects(() => h.call('loci_recall', { query: '缓存', excluding: Array.from({ length: 9 }, (_, i) => `session:s${i}`) }, 'session-reader'), /excluding must have at most 8 items/);
});

test('loci_recall honours within and excluding end-to-end and prints the node ids they accept', async (t) => {
  const h = await seed(t);
  const all = await h.call('loci_recall', { query: '缓存', detail: 'full' }, 'session-reader');
  assert.deepEqual(episodeIds(all).sort(), [h.a.entry.id, h.b.entry.id].sort(), 'without a filter both sessions are visible');

  // The rendered origin must give the reader the ids that the filter accepts.
  const rendered = h.text('loci_recall', {}, all);
  assert.ok(rendered.includes(`[${h.sessionA}]`), 'recall prints the leaf session node id in brackets');
  assert.ok(rendered.includes(`[${h.sessionB}]`));
  assert.ok(rendered.includes(`[${h.workspaceId}]`), 'recall prints the workspace node id in brackets');

  const onlyA = await h.call('loci_recall', { query: '缓存', within: [h.sessionA] }, 'session-reader');
  assert.deepEqual(episodeIds(onlyA), [h.a.entry.id]);
  assert.equal(onlyA.returned, 1);

  const withoutB = await h.call('loci_recall', { query: '缓存', excluding: [h.sessionB] }, 'session-reader');
  assert.deepEqual(episodeIds(withoutB), [h.a.entry.id]);

  const bothSessions = await h.call('loci_recall', { query: '缓存', within: [h.sessionA, h.sessionB] }, 'session-reader');
  assert.deepEqual(episodeIds(bothSessions).sort(), [h.a.entry.id, h.b.entry.id].sort(), 'within unions subtrees');

  const wholeWorkspace = await h.call('loci_recall', { query: '缓存', within: [h.workspaceId] }, 'session-reader');
  assert.deepEqual(episodeIds(wholeWorkspace).sort(), [h.a.entry.id, h.b.entry.id].sort(), 'a workspace id includes all sessions under it');

  const nothing = await h.call('loci_recall', { query: '缓存', excluding: [h.workspaceId] }, 'session-reader');
  assert.deepEqual(episodeIds(nothing), [], 'excluding the workspace removes everything inside it');
  assert.equal(nothing.total, 0);
  assert.match(h.text('loci_recall', {}, nothing), /nothing remembered/);

  // set difference: everything except B, scoped further by excluding the workspace's sibling? Compose within ∧ ¬excluding.
  const onlyAComposed = await h.call('loci_recall', { query: '缓存', within: [h.workspaceId], excluding: [h.sessionB] }, 'session-reader');
  assert.deepEqual(episodeIds(onlyAComposed), [h.a.entry.id], 'excluding subtracts from within');
});

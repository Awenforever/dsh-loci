import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * Recall is the boundary.
 *
 * Nothing is hidden from a reader by the system. The reader narrows when it has a reason, and it narrows in the same
 * currency as the memory itself — a place in the tree. `within` unions subtrees, `excluding` subtracts: set algebra,
 * with "the whole tree" as the default.
 *
 * Two properties matter beyond the mechanics:
 *   - a memory from another branch is *visible by default*. The GitHub lesson from last month's session applies to the
 *     GitHub problem today, and a system that partitions by directory would never show it.
 *   - results carry their path, because the path is how a reader decides whether to open one.
 */

const record = (playground, sessionId, overrides) => {
  const defs = createTools({ store: playground.store, config: (key) => DEFAULTS[key], log: undefined });
  return defs
    .find((definition) => definition.name === 'loci_record')
    .execute(
      {
        class: 'episode',
        title: '一条经历',
        body: '内容。',
        situation: 's',
        attempt: 'a',
        outcome: 'o',
        next: 'n',
        evidence: 'tool/call 1',
        ...overrides,
      },
      { agent: { session: { id: sessionId, header: { cwd: playground.home, agentPreset: 'ptc' } } }, signal: { aborted: false } },
    );
};

const find = (store, request) =>
  search(store, {
    statuses: ['verified', 'candidate', 'disputed'],
    limit: 20,
    detail: 'snippet',
    sessionId: 'session-reader',
    now: Date.now(),
    ...request,
  });

test('a memory from another session is visible by default', async (t) => {
  const playground = openTestStore(t);
  const written = await record(playground, 'session-author', {
    title: 'GitHub 认证失败的排查',
    body: '清掉旧 token 后重新登录。',
  });

  // The reader is in a different session entirely. Under the old scope partition this memory was invisible unless the
  // two happened to share a directory; under the tree it is simply there, and the reader decides.
  const result = await find(playground.store, { query: 'GitHub 认证失败' });
  assert.ok(
    result.hits.some((hit) => hit.id === written.entry.id),
    'a lesson from another session must be reachable',
  );
});

test('a result carries the path, so a reader can judge it without opening it', async (t) => {
  const playground = openTestStore(t);
  await record(playground, 'session-with-path', { title: '带路径的记忆', body: '正文。' });

  const result = await find(playground.store, { query: '带路径的记忆' });
  const hit = result.hits[0];
  assert.ok(typeof hit.path === 'string' && hit.path.includes('session:session-with-path'), 'the path must come back');
  // Labels too: `session:<uuid>` alone tells a reader nothing, which defeats the purpose of carrying the path.
  assert.ok(Array.isArray(hit.pathLabels) && hit.pathLabels.length >= 5);
});

test('within narrows to a subtree, and it is a union when several are named', async (t) => {
  const playground = openTestStore(t);
  const a = await record(playground, 'session-alpha', { title: '甲项目的经验', body: '甲项目的正文。' });
  const b = await record(playground, 'session-beta', { title: '乙项目的经验', body: '乙项目的正文。' });

  const onlyA = await find(playground.store, { query: '项目的经验', within: ['session:session-alpha'] });
  assert.deepEqual(
    onlyA.hits.map((hit) => hit.id),
    [a.entry.id],
    'naming one session must select exactly that branch',
  );

  const both = await find(playground.store, {
    query: '项目的经验',
    within: ['session:session-alpha', 'session:session-beta'],
  });
  assert.equal(both.hits.length, 2, 'two branches named is their union');
  assert.ok(both.hits.some((hit) => hit.id === b.entry.id));
});

test('excluding subtracts a subtree without touching the rest', async (t) => {
  const playground = openTestStore(t);
  const keep = await record(playground, 'session-keep', { title: '要保留的经验', body: '保留的正文。' });
  const drop = await record(playground, 'session-drop', { title: '要排除的经验', body: '排除的正文。' });

  const result = await find(playground.store, { query: '的经验', excluding: ['session:session-drop'] });
  const ids = result.hits.map((hit) => hit.id);
  assert.ok(ids.includes(keep.entry.id), 'the rest of the tree is untouched');
  assert.ok(!ids.includes(drop.entry.id), 'the named branch is gone');
});

test('within and excluding compose as set difference', async (t) => {
  const playground = openTestStore(t);
  const a = await record(playground, 'session-one', { title: '并集里的甲', body: '甲。' });
  const b = await record(playground, 'session-two', { title: '并集里的乙', body: '乙。' });

  // Select both, then subtract one: (∪ within) − (∪ excluding).
  const result = await find(playground.store, {
    query: '并集里的',
    within: ['session:session-one', 'session:session-two'],
    excluding: ['session:session-two'],
  });
  assert.deepEqual(result.hits.map((hit) => hit.id), [a.entry.id]);
  assert.ok(!result.hits.some((hit) => hit.id === b.entry.id));
});

test('a wider node selects everything beneath it', async (t) => {
  const playground = openTestStore(t);
  const one = await record(playground, 'session-branch-one', { title: '同支的甲', body: '甲。' });
  const two = await record(playground, 'session-branch-two', { title: '同支的乙', body: '乙。' });

  // The workspace node is an ancestor of both sessions, so naming it selects both — that is what makes `user:<uid>`
  // mean "all of my memory, on every device".
  const chain = playground.store.get(one.entry.id).entry.path.split('/').filter(Boolean);
  const workspace = chain[3];
  const result = await find(playground.store, { query: '同支的', within: [workspace] });
  const ids = result.hits.map((hit) => hit.id);
  assert.ok(ids.includes(one.entry.id) && ids.includes(two.entry.id), 'an ancestor selects its whole subtree');
});

test('a prefix that would match as a wildcard does not widen the subtree', async (t) => {
  // Node keys can contain `%` and `_` — a Windows path in a workspace key does. Matching with LIKE would treat those as
  // wildcards and silently pull in branches the reader never named.
  const playground = openTestStore(t);
  const a = await record(playground, 'session-100%', { title: '百分号甲', body: '甲。' });
  const b = await record(playground, 'session-100X', { title: '百分号乙', body: '乙。' });

  const result = await find(playground.store, { query: '百分号', within: ['session:session-100%'] });
  const ids = result.hits.map((hit) => hit.id);
  assert.ok(ids.includes(a.entry.id));
  assert.ok(!ids.includes(b.entry.id), '% must not act as a wildcard');
});

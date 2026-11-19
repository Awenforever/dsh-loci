import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * An alias that the index contains but admission rejects is not an alias.
 *
 * The full-text row has always been built from title + body + tags + aliases, so a raw MATCH found a rewritten entry by
 * its old title. Admission and scoring then looked only at title and body and discarded it — the acceptance criterion
 * "old keywords still find the new entry" was false end to end while looking correct at the index.
 */

const write = (store, scopes, overrides) =>
  store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    ...overrides,
  }).entry;

async function find(store, scopes, query) {
  const result = await search(store, {
    query,
    scopeKeys: [scopes.workspace],
    statuses: ['verified', 'candidate', 'disputed'],
    limit: 10,
    detail: 'snippet',
    sessionId: 'session-alias',
    scopeKey: scopes.workspace,
  });
  return (result.hits ?? []).map((hit) => hit.id ?? hit.entry?.id);
}

test('a wording change leaves the old title searchable through an alias', async (t) => {
  const { store, scopes } = openTestStore(t);
  const entry = write(store, scopes, { title: '橘子苹果香蕉', body: '这是一条关于水果的记录。' });

  store.update(entry.id, { title: '铁路桥梁隧道', body: '这是一条关于工程的记录。', change: 'wording' });

  // The old words exist only as an alias now; a reader who remembers the old title must still reach the entry.
  const hits = await find(store, scopes, '橘子苹果香蕉');
  assert.ok(hits.includes(entry.id), `the inherited title must still find the entry, got ${JSON.stringify(hits)}`);
});

test('a tag is searchable, because it is text the index already contains', async (t) => {
  const { store, scopes } = openTestStore(t);
  const entry = write(store, scopes, { title: '一条记录', body: '正文。', tags: ['蜜桃乌龙'] });

  const hits = await find(store, scopes, '蜜桃乌龙');
  assert.ok(hits.includes(entry.id), `a tag must be able to carry a query on its own, got ${JSON.stringify(hits)}`);
});

test('the current title outranks an inherited one', async (t) => {
  const { store, scopes } = openTestStore(t);
  const current = write(store, scopes, { title: '当前的词', body: '正文里也提到 当前的词。' });
  const old = write(store, scopes, { title: '当前的词', body: '旧条目。' });
  store.update(old.id, { title: '无关标题', body: '无关正文。', change: 'wording' });

  const hits = await find(store, scopes, '当前的词');
  assert.equal(hits[0], current.id, 'an alias is evidence the entry used to be about the query, not that it is now');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';
import { buildQueryPlan } from '../../src/host/store/tokenize.js';
import { lexicalDetail } from '../../src/host/store/search.js';

/**
 * Mixed-language admission (2026-12-20, round 33/34).
 *
 * A real owner question mixes Chinese framing with English technical words:
 * "DSH 插件 engines.dsh 版本门禁 semver 怎么判". The CJK-run span rule saw only filler bigrams and rejected the
 * entry — measured on a read-only copy of 229 live memories: 4 of 20 hand-written questions returned zero hits
 * even though the right memory matched more Latin words than any other row. Latin content words are now evidence
 * in a mixed query too, but only when the match is carried by non-hub, non-function content words.
 */
async function seed(t) {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  store.write({ ...fields, class: 'procedure', trustSource: 'user', title: '判定 DSH 插件 engines.dsh 门禁：必须按 includePrerelease 复算', body: '用 semver.satisfies 并带 includePrerelease 选项，0.3.0-rc.2 才能通过 >=0.3.0-rc.1 <0.3.0。' });
  store.write({ ...fields, class: 'procedure', trustSource: 'user', title: 'Run CollabCenter check-docs on Windows without python3 on PATH', body: 'Use the bundled Node build and pass the repo directory explicitly.' });
  store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'dsh-loci 8.4.0 release red on Linux', body: 'Same-millisecond governance backups collided in the release job.' });
  store.write({ ...fields, class: 'boundary', trustSource: 'user', title: 'Validate dsh-panel-dock changes on valentines before installing', body: 'Install only after the valentines test window confirms the dock layout.' });
  store.write({ ...fields, class: 'episode', trustSource: 'user', title: '写作规范', body: 'Use "the", "how" and "to" in the how-to guide.' });
  store.write({ ...fields, class: 'procedure', trustSource: 'user', title: 'alpha 服务发布顺序', body: '先 staging 后 canary。' });
  return { store, scopes };
}
const run = (store, scopes, query) => search(store, { query, scopeKeys: [scopes.workspace], statuses: ['active'], limit: 10, detail: 'snippet' });

test('a mixed-language question finds its entry through topical English words when the Chinese bigrams are filler', async (t) => {
  const { store, scopes } = await seed(t);
  const cases = [
    ['DSH 插件 engines.dsh 版本门禁 semver 怎么判', /engines\.dsh/],
    ['dsh-loci 8.4.0 Linux release 为什么红', /release red on Linux/],
    ['怎么在 Windows 上跑 check-docs 没有 python3', /check-docs on Windows/],
    ['dsh-panel-dock 改动要在哪验证', /dsh-panel-dock changes/],
  ];
  for (const [query, expected] of cases) {
    const result = await run(store, scopes, query);
    assert.ok(result.hits.length > 0, `${query} should match on its English content words`);
    assert.match(result.hits[0].title, expected, `${query} → ${result.hits[0].title}`);
  }
});

test('English function words in a mixed query are never evidence', async (t) => {
  const { store, scopes } = await seed(t);
  for (const query of ['今天天气怎么样 the how to', '今天天气怎么样 the', '中午吃什么好呢 ok', '完全无关的问题 please']) {
    const result = await run(store, scopes, query);
    assert.equal(result.hits.length, 0, `${query} must not be admitted by function words`);
  }
});

test('a mixed query needs at least half of its content words and at least one of them', async (t) => {
  const { store, scopes } = await seed(t);
  const offTopic = await run(store, scopes, '如何处理 alpha beta gamma');
  assert.equal(offTopic.hits.length, 0, 'one matched content word out of three is below the half-coverage bar');
  const topic = await run(store, scopes, '如何处理 alpha');
  assert.equal(topic.hits.length, 1);
  assert.match(topic.hits[0].title, /alpha 服务发布顺序/);
});

test('lexicalDetail counts word tokens separately and excludes hub words and English function words from evidence', () => {
  // hub predicate excludes "dsh" as too common; "panel" is a content word.
  const hubOnlyDsh = (token) => token === 'dsh';
  const a = lexicalDetail({ title: 'dsh panel notes', body: '' }, buildQueryPlan('dsh panel 说明', { hub: hubOnlyDsh }));
  assert.equal(a.latinTokens, 2);
  assert.equal(a.latinMatched, 2);
  assert.equal(a.latinStrongTokens, 1, 'dsh is a hub word, panel is content');
  assert.equal(a.latinStrongMatched, 1);
  const b = lexicalDetail({ title: 'dsh only notes', body: '' }, buildQueryPlan('dsh panel 说明', { hub: hubOnlyDsh }));
  assert.equal(b.latinStrongMatched, 0, 'a hub word plus an unmatched content word is not evidence');
  const c = lexicalDetail({ title: 'the how to panel notes', body: '' }, buildQueryPlan('the how to panel 说明'));
  assert.equal(c.latinTokens, 4);
  assert.equal(c.latinStrongTokens, 1, 'the/how/to are function words, only panel is content');
  assert.equal(c.latinStrongMatched, 1);
  // Pure-CJK queries have no word tokens at all: the span rule is unchanged.
  const zh = lexicalDetail({ title: '回滚窗口是三十分钟', body: '' }, buildQueryPlan('回滚窗口多久？'));
  assert.equal(zh.latinTokens, 0);
  assert.equal(zh.latinStrongTokens, 0);
});

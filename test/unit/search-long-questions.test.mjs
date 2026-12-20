import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search, lexicalDetail } from '../../src/host/store/search.js';
import { buildQueryPlan } from '../../src/host/store/tokenize.js';

/**
 * Long natural-language questions and mixed queries that bury their English technical terms in a Chinese sentence
 * (2026-12-20, E142; found with an independently authored 40-question set on a scratch copy of the live store).
 *
 * Two defects: (1) `lexicalDetail` scored only the first 12 tokens of the plan; in a mixed query the CJK bigrams of
 * the Chinese sentence came first, so the Latin technical terms that matched the target were never scored — the
 * target was admitted but scored 0.000 and lost to unrelated rows. (2) word-only queries were admitted only when half
 * of ALL tokens matched; a long English question has many words no short memory repeats, so targets matching several
 * distinctive content words were never admitted.
 */
test('lexicalDetail scores word tokens before CJK bigrams: a mixed query no longer gives its Latin matches zero', () => {
  const query = 'PowerShell 里写 $pid = Get-Content web.pid 为什么没赋上值，后面的 Stop-Process 还把自己的 shell 杀了？';
  const row = {
    title: 'PowerShell $pid is read-only: assigning silently fails, then Stop-Process kills the shell',
    body: 'In pwsh 5.1, $pid = Get-Content web.pid does not set it; Stop-Process -Id ([int]$pid) kills the shell running your command.',
  };
  const plan = buildQueryPlan(query);
  // Precondition: the old 12-token slice (plan.tokens first 12) was all CJK bigrams, none of them in this row.
  const oldSlice = plan.tokens.filter((t) => t.length >= 2).slice(0, 12);
  assert.ok(oldSlice.every((t) => !/^[a-z0-9_]+$/.test(t)), 'the old slice was entirely CJK bigrams');
  const detail = lexicalDetail(row, plan);
  assert.ok(detail.score > 0.5, `Latin matches must be scored (got ${detail.score})`);
  assert.ok(detail.latinStrongMatched >= 6);
  // pure-CJK queries are unchanged: no word tokens, same bigram slice
  const zh = lexicalDetail({ title: '回滚窗口是三十分钟', body: '' }, buildQueryPlan('回滚窗口多久？'));
  assert.equal(zh.latinTokens, 0);
  assert.ok(zh.score > 0);
});

async function seed(t) {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  store.write({ ...fields, class: 'procedure', trustSource: 'user', title: 'ResizeObserver keeps the docked panel in sync', body: 'Use ResizeObserver and MutationObserver on the panel anchor instead of a slow timer.' });
  store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'Other note about the weather', body: 'It is a note about the weather in Paris today; nothing else.' });
  return { store, scopes };
}
const run = (store, scopes, query) => search(store, { query, scopeKeys: [scopes.workspace], statuses: ['active'], limit: 10, detail: 'snippet' });

test('a long English question is admitted on three matched content words even when half of all tokens do not match', async (t) => {
  const { store, scopes } = await seed(t);
  const query = 'How should the docked panel follow the session height immediately when the stage is resized, replaced, or removed, instead of relying on a slow timer?';
  const plan = buildQueryPlan(query);
  assert.equal(plan.runs.length, 0, 'word-only query');
  const target = lexicalDetail({ title: 'ResizeObserver keeps the docked panel in sync', body: 'Use ResizeObserver and MutationObserver on the panel anchor instead of a slow timer.' }, plan);
  assert.ok(target.coverage < 0.5, `the old half-token rule would have rejected it (coverage ${target.coverage})`);
  assert.ok(target.latinStrongMatched >= 3, `content words matched: ${target.latinStrongMatched}`);
  const result = await run(store, scopes, query);
  assert.ok(result.hits.length >= 1, 'admitted by content-word evidence');
  assert.match(result.hits[0].title, /ResizeObserver keeps the docked panel/);
});

test('an unrelated English question with fewer than three content-word matches stays empty', async (t) => {
  const { store, scopes } = await seed(t);
  for (const query of ['How do I cook pasta al dente at home?', 'What causes thunder and lightning during summer storms?']) {
    const result = await run(store, scopes, query);
    assert.equal(result.hits.length, 0, `${query} must not be admitted`);
  }
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 49 — recall's counts and partition filters.
 *
 * Three defects this file pins:
 *   1. `total` was the size of the internal fetch page (`seen.size`, at most `limit * 4`), so twelve matches with
 *      `limit: 1` were reported as "4 matched, 1 shown".
 *   2. The `class` argument was filtered only after the search page came back: other classes could fill the page and
 *      starve the requested class, and the reported total counted those other classes. The class filter now goes
 *      into the search (`classes`), so totals are class-scoped and matches cannot be crowded out.
 *   3. With no query, recall uses the recent-listing path, which ignored `within` / `excluding` / `class`; and in the
 *      query path `within` / `excluding` replaced the scope keys instead of intersecting them. The partition now
 *      always intersects the selected scope and cannot widen it, with or without a query.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const execFor = (sessionId) => ({
    agent: { session: { id: sessionId, header: { cwd: opened.home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  });
  return { ...opened, byName, execFor };
}

const recordEpisode = (h, sessionId, overrides = {}) =>
  h.byName.get('loci_record').execute(
    {
      class: 'episode',
      title: '计数与过滤用经历',
      body: '计数与过滤用经历正文。',
      situation: '触发-计数',
      attempt: '尝试-计数',
      outcome: '结果-计数',
      next: '下次-计数',
      evidence: 'tool/call 49',
      ...overrides,
    },
    h.execFor(sessionId),
  );

const recordProcedure = (h, sessionId, index, overrides = {}) =>
  h.byName.get('loci_record').execute(
    {
      class: 'procedure',
      title: `计数与过滤用流程-${index}`,
      body: `计数与过滤用流程正文 ${index}。`,
      goal: '计数与过滤目标',
      when: '计数与过滤场合',
      steps: ['先检查', '再确认'],
      outcomeKey: '过滤后的计数正确',
      verifyCmd: 'node --version',
      evidence: `tool/call 49-${index}`,
      ...overrides,
    },
    h.execFor(sessionId),
  );

test('loci_recall reports how many entries matched, not the size of its internal fetch page', async (t) => {
  const h = harness(t);
  for (let i = 1; i <= 12; i += 1) {
    await recordEpisode(h, 'session-count', { title: `发布窗口核查-${i}`, body: `发布窗口核查 第 ${i} 条` });
  }
  const recall = h.byName.get('loci_recall');
  const value = await recall.execute({ query: '发布窗口核查', limit: 1 }, h.execFor('session-reader'));
  assert.equal(value.total, 12, 'all twelve matches are counted even though the internal page holds only limit*4 = 4');
  assert.equal(value.returned, 1, 'the per-group slice still shows one');
  assert.equal(value.hasMore, true);
  assert.equal(value.partial, true);
  const text = recall.output.render({}, value)[0].text;
  assert.match(text, /12 matched, 1 shown/);
  assert.match(text, /Showing 1 of 12\./);
});

test('class filter is pushed into the search: totals are class-scoped and matches are not crowded out by other classes', async (t) => {
  const h = harness(t);
  for (let i = 1; i <= 12; i += 1) {
    await recordProcedure(h, 'session-class', i, { title: `分片令牌 流程-${i}`, body: `分片令牌 流程正文 ${i}` });
  }
  await recordEpisode(h, 'session-class', { title: '分片令牌 经历甲', body: '分片令牌 经历正文甲' });
  await recordEpisode(h, 'session-class', { title: '分片令牌 经历乙', body: '分片令牌 经历正文乙' });
  const recall = h.byName.get('loci_recall');
  const reader = h.execFor('session-reader');

  const proc = await recall.execute({ query: '分片令牌', class: 'procedure', limit: 1 }, reader);
  assert.equal(proc.total, 12, 'the total counts only procedures');
  assert.equal(proc.returned, 1);
  assert.equal(proc.hasMore, true);
  assert.equal(proc.groups.procedure.length, 1);
  assert.equal(proc.groups.episode.length, 0);
  assert.equal(proc.groups.boundary.length, 0);

  const ep = await recall.execute({ query: '分片令牌', class: 'episode', limit: 1 }, reader);
  assert.equal(ep.total, 2, 'the total counts only episodes');
  assert.equal(ep.returned, 1);
  assert.equal(ep.hasMore, true);
  assert.equal(ep.groups.episode.length, 1, 'episodes are found even though procedures outnumber them twelve to two');
  assert.equal(ep.groups.procedure.length, 0);

  const all = await recall.execute({ query: '分片令牌', limit: 1 }, reader);
  assert.equal(all.total, 14, 'without a class filter every matching class is counted');
  assert.ok(all.returned >= 1 && all.returned <= 3, 'the page shows at most one per non-empty group');
  assert.ok(all.groups.procedure.length <= 1 && all.groups.episode.length <= 1 && all.groups.boundary.length <= 1);
  assert.equal(all.hasMore, true);
});

test('loci_recall without a query honors within, excluding and class', async (t) => {
  const h = harness(t);
  const ep = await recordEpisode(h, 'session-list-one', { title: '列出时过滤经历', body: '列出时过滤经历正文' });
  await recordProcedure(h, 'session-list-two', 1, { title: '列出时过滤流程', body: '列出时过滤流程正文' });
  const workspaceId = ep.entry.path.split('/').find((part) => part.startsWith('workspace:'));
  const recall = h.byName.get('loci_recall');
  const reader = h.execFor('session-reader');

  const all = await recall.execute({}, reader);
  assert.equal(all.total, 2);
  assert.equal(all.returned, 2);

  const onlyProc = await recall.execute({ class: 'procedure' }, reader);
  assert.equal(onlyProc.total, 1, 'the class filter applies to the listing total too');
  assert.equal(onlyProc.returned, 1);
  assert.equal(onlyProc.groups.procedure.length, 1);
  assert.equal(onlyProc.groups.episode.length, 0);

  const none = await recall.execute({ excluding: [workspaceId] }, reader);
  assert.equal(none.total, 0, 'excluding the workspace removes the listed entries');
  assert.equal(none.returned, 0);
  assert.match(recall.output.render({}, none)[0].text, /nothing remembered/);

  const onlyEp = await recall.execute({ within: [ep.entry.nodeId] }, reader);
  assert.equal(onlyEp.total, 1);
  assert.equal(onlyEp.returned, 1);
  assert.equal(onlyEp.groups.episode.length, 1);
  assert.equal(onlyEp.groups.procedure.length, 0);
});

test('within and excluding intersect the selected scope and cannot widen it', async (t) => {
  const h = harness(t);
  const ep = await recordEpisode(h, 'session-scope-source', { title: '范围交集经历', body: '范围交集经历正文' });
  const recall = h.byName.get('loci_recall');
  const reader = h.execFor('session-reader');

  const widened = await recall.execute({ query: '范围交集经历', scope: 'global', within: [ep.entry.nodeId] }, reader);
  assert.equal(widened.total, 0, 'a workspace entry cannot be pulled into a global-only read by naming its session');
  assert.equal(widened.returned, 0);

  const omittedWidened = await recall.execute({ scope: 'global', within: [ep.entry.nodeId] }, reader);
  assert.equal(omittedWidened.total, 0, 'the same intersection holds on the no-query listing path');

  const globalOnly = await recall.execute({ query: '范围交集经历', scope: 'global' }, reader);
  assert.equal(globalOnly.total, 0);

  const inWorkspace = await recall.execute({ query: '范围交集经历', scope: 'workspace', within: [ep.entry.nodeId] }, reader);
  assert.equal(inWorkspace.total, 1);
  assert.equal(inWorkspace.returned, 1);

  const excludedWithin = await recall.execute({ query: '范围交集经历', scope: 'workspace', excluding: [ep.entry.nodeId] }, reader);
  assert.equal(excludedWithin.total, 0);
});

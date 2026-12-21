import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 48 — two promised-but-missing renderings.
 *
 * 1. `loci_get` is where a reader lands after recall (or after receiving an id from elsewhere). It printed the class
 *    fields but not where the memory came from; recall has printed `from:` with bracketed node ids since 8.6.6.
 *    The get view must carry the same origin line so provenance is visible wherever an entry is read.
 * 2. The `loci_revise` description and stale-fields hint both say recall shows an episode's structured shape
 *    (`when / attempt / outcome / next`) beside its body, but the recall renderer printed only `when`. It now
 *    prints all four, as `loci_get` always did.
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
      title: '出处与经历字段的渲染',
      body: '一条用于检查出处行与经历结构化字段渲染的记忆。',
      situation: '触发条件-77',
      attempt: '尝试动作-77',
      outcome: '观察结果-77',
      next: '下次做法-77',
      evidence: 'tool/call 77',
      sessionTitle: '出处验证会话',
      ...overrides,
    },
    h.execFor(sessionId),
  );

test('loci_get prints the same from: origin as recall, with bracketed session and workspace node ids', async (t) => {
  const h = harness(t);
  const written = await recordEpisode(h, 'session-get-origin');
  const entry = written.entry;
  assert.equal(entry.nodeId, 'session:session-get-origin');
  const workspaceId = entry.path.split('/').find((part) => part.startsWith('workspace:'));
  assert.ok(workspaceId, 'the recorded entry carries a workspace node in its path');

  const getDef = h.byName.get('loci_get');
  const value = await getDef.execute({ id: entry.id }, h.execFor('session-get-origin'));
  const text = getDef.output.render({}, value)[0].text;
  assert.ok(Array.isArray(value.entry.pathLabels) && value.entry.pathLabels.length >= 5, 'labels are attached to the read entry');
  assert.match(text, /^from: /m, 'loci_get renders the origin line');
  assert.ok(text.includes(`session「出处验证会话」 [${entry.nodeId}]`), 'the session label and its bracketed node id are printed');
  const workspaceLabel = value.entry.pathLabels.find((node) => node.kind === 'workspace')?.label;
  assert.ok(typeof workspaceLabel === 'string' && workspaceLabel.length > 0, 'the workspace node carries its label');
  assert.ok(text.includes(`workspace「${workspaceLabel}」 [${workspaceId}]`), 'the workspace label and its bracketed node id are printed');
  assert.ok(text.indexOf(`[${entry.nodeId}]`) < text.indexOf(`[${workspaceId}]`), 'leaf first');

  const recallDef = h.byName.get('loci_recall');
  const recalled = await recallDef.execute({ query: '出处与经历字段的渲染' }, h.execFor('session-reader'));
  const recallText = recallDef.output.render({}, recalled)[0].text;
  const fromLine = (s) => s.split('\n').find((line) => line.trim().startsWith('from: ')).trim();
  assert.equal(fromLine(text), fromLine(recallText), 'get and recall print the identical origin line for the same entry');
});

test('loci_get omits the origin line when an entry predates the provenance tree', async (t) => {
  const h = harness(t);
  // A memory written before the tree existed: no path, so no fabricated origin.
  const legacy = h.store.write({
    ...workspaceFields(h.scopes),
    class: 'episode',
    trustSource: 'user',
    title: '没有出处的旧记忆 get',
    body: '正文。',
  });
  assert.equal(legacy.entry.path, null, 'the legacy fixture really has no provenance path');
  const getDef = h.byName.get('loci_get');
  const value = await getDef.execute({ id: legacy.entry.id }, h.execFor('session-reader'));
  const text = getDef.output.render({}, value)[0].text;
  assert.doesNotMatch(text, /^from: /m, 'no origin line for an entry with no provenance');
});

test('loci_recall prints an episode structured attempt / next / outcome beside when, as loci_get does', async (t) => {
  const h = harness(t);
  const written = await recordEpisode(h, 'session-episode-fields');
  const recallDef = h.byName.get('loci_recall');
  const value = await recallDef.execute({ query: '出处与经历字段的渲染' }, h.execFor('session-reader'));
  const text = recallDef.output.render({}, value)[0].text;
  assert.match(text, /    when: 触发条件-77/);
  assert.match(text, /    attempt: 尝试动作-77/);
  assert.match(text, /    next: 下次做法-77/);
  assert.match(text, /    outcome: 观察结果-77/);

  const getDef = h.byName.get('loci_get');
  const got = await getDef.execute({ id: written.entry.id }, h.execFor('session-episode-fields'));
  const getText = getDef.output.render({}, got)[0].text;
  for (const line of ['when: 触发条件-77', 'attempt: 尝试动作-77', 'next: 下次做法-77', 'outcome: 观察结果-77']) {
    assert.ok(getText.includes(line), `loci_get still shows ${line}`);
  }
});

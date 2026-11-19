import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * `loci_record` and `loci_graduate`.
 *
 * Recording is the only way memory is written now — the extraction pipeline is gone — so the refusals matter as much
 * as the successes. Each class can be wrong in a way the others cannot, and a missing piece is refused rather than
 * defaulted, because a default records a weaker claim than the caller meant to make.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-record', header: { cwd: opened.home } } },
    signal: { aborted: false },
  };
  const call = (name, args) => byName.get(name).execute(args, exec);
  const text = (name, args, value) =>
    byName
      .get(name)
      .output.render(args, value)
      .map((block) => block.text)
      .join('\n');
  return { ...opened, call, text, byName };
}

// ---------------------------------------------------------------- episode

const episode = {
  class: 'episode',
  title: '召回消息没有 id，会话打不开',
  body: '注入的 user 消息缺 id，宿主加载时会拒绝整个会话。',
  situation: '给 agent/pre-step 注入一条召回消息',
  attempt: '只写了 role 和 source，觉得够用',
  outcome: '宿主 assertMessageEventShape 抛 lacks an identified message',
  next: '注入的消息必须带非空 id',
  evidence: 'tool/call 3612 · assertMessageEventShape 原文',
};

test('an episode is stored with all five parts and the session it came from', async (t) => {
  const { store, call } = harness(t);
  const result = await call('loci_record', episode);

  assert.equal(result.entry.class, 'episode');
  assert.equal(result.entry.sourceSession, 'session-record');
  assert.equal(result.entry.whenCondition, episode.situation);
  assert.equal(result.entry.next, episode.next, 'next must survive into a field a reader can act on');
  // The session is the directory: writing records the first hit as well as the birth.
  assert.ok(Array.isArray(result.entry.hitSessions) && result.entry.hitSessions.length === 1);
});

test('an episode without evidence is refused', async (t) => {
  const { call } = harness(t);
  const { evidence, ...noEvidence } = episode;
  await assert.rejects(
    () => call('loci_record', noEvidence),
    /needs evidence/,
    'a result you cannot point at is a guess',
  );
});

test('an episode missing one of its parts is refused, and the refusal names the part', async (t) => {
  const { call } = harness(t);
  const { outcome, ...noOutcome } = episode;
  await assert.rejects(() => call('loci_record', noOutcome), /needs outcome/);
});

// ---------------------------------------------------------------- procedure

const procedure = {
  class: 'procedure',
  title: '截一张 DSH 的真实界面',
  body: '用 CDP 驱动页面并截图。',
  goal: '证明 UI 改动真的渲染出来了',
  when: '打包版没有刷新菜单，只能驱动页面',
  steps: ['从 credentials 读 key', '签一个 cookie', '打开目标页面', '截图'],
  outcomeKey: '一张真实窗口的 png',
  verifyCmd: 'node scripts/diag/dsh-ui-shot.mjs',
  evidence: 'dsh-ui-shot.mjs 退出码 0，产出 1007x686 png',
};

test('a procedure is stored with its tree fields', async (t) => {
  const { call } = harness(t);
  const result = await call('loci_record', procedure);

  assert.equal(result.entry.class, 'procedure');
  assert.equal(result.entry.goal, procedure.goal);
  assert.equal(result.entry.outcomeKey, procedure.outcomeKey);
  assert.deepEqual(result.entry.steps, procedure.steps);
  assert.equal(result.entry.verifyCmd, procedure.verifyCmd);
});

test('a procedure without a verification command is refused', async (t) => {
  const { call } = harness(t);
  const { verifyCmd, ...noVerify } = procedure;
  // A procedure nobody can re-run is a story about the past, so this is a refusal rather than an optional field.
  await assert.rejects(() => call('loci_record', noVerify), /needs verifyCmd/);
});

test('a procedure without steps is refused', async (t) => {
  const { call } = harness(t);
  const { steps, ...noSteps } = procedure;
  await assert.rejects(() => call('loci_record', noSteps), /needs steps/);
});

test('two procedures reaching one outcome by different steps are both kept', async (t) => {
  const { store, call } = harness(t);
  await call('loci_record', procedure);
  const second = await call('loci_record', {
    ...procedure,
    title: '截一张 DSH 的真实界面（另一种做法）',
    steps: ['找到窗口句柄', '直接抓图', '保存'],
  });

  // Both survive: they are alternatives, and losing one would delete a working fallback.
  assert.equal(second.entry.class, 'procedure');
  const count = store.db
    .prepare("SELECT COUNT(*) AS n FROM memory WHERE class = 'procedure' AND valid_to IS NULL")
    .get();
  assert.equal(Number(count.n), 2, 'alternatives must not be collapsed on write');
});

// ---------------------------------------------------------------- boundary

const boundary = {
  class: 'boundary',
  title: '不要覆盖 node_modules 里的插件文件',
  body: '客户端改动要走插件图，覆盖不会热替换。',
  constraint: 'must not overwrite files under node_modules/<plugin>/',
  evidence: '覆盖 client.js 后页面仍是旧代码，dsh-client-hmr 不替换已加载模块',
  strength: 'hard',
};

test('a boundary is stored with its strength', async (t) => {
  const { call } = harness(t);
  const result = await call('loci_record', boundary);

  assert.equal(result.entry.class, 'boundary');
  assert.equal(result.entry.strength, 'hard');
  assert.equal(result.entry.applies, 'topic', 'the conservative default: only when the subject comes up');
});

test('a boundary without the rule itself is refused', async (t) => {
  const { call } = harness(t);
  const { constraint, ...noConstraint } = boundary;
  await assert.rejects(() => call('loci_record', noConstraint), /needs constraint/);
});

test('a boundary without evidence is refused', async (t) => {
  const { call } = harness(t);
  const { evidence, ...noEvidence } = boundary;
  await assert.rejects(() => call('loci_record', noEvidence), /needs evidence/);
});

test('a record without a class is refused', async (t) => {
  const { call } = harness(t);
  await assert.rejects(() => call('loci_record', { title: 'x', body: 'y' }), /class is required/);
});

// ---------------------------------------------------------------- graduate

test('graduation proposes and never writes the governance file', async (t) => {
  const { store, call, text } = harness(t);
  const written = await call('loci_record', boundary);

  const value = await call('loci_graduate', {
    id: written.entry.id,
    text: '- 不要覆盖 node_modules 里的插件文件；走插件管理器或 dsh plugin。',
    why: '三个不同会话都撞到过同一个失败',
  });

  assert.equal(value.proposal.state, 'proposed', 'a proposal is not a decision');
  assert.equal(value.proposal.memoryId, written.entry.id);

  const rendered = text('loci_graduate', {}, value);
  assert.ok(rendered.includes('nothing has been written to AGENTS.md'), 'the result must say so explicitly');

  // The proposal survives on the entry, so it outlives the session that raised it.
  const stored = store.get(written.entry.id).entry;
  assert.ok(Array.isArray(stored.lineage.proposals) && stored.lineage.proposals.length === 1);
  assert.equal(stored.lineage.proposals[0].state, 'proposed');
});

test('graduation carries the evidence for why it is worth promoting', async (t) => {
  const { store, call } = harness(t);
  const written = await call('loci_record', boundary);
  store.recordHit(written.entry.id, { sessionId: 'session-other', workspace: 'workspace-elsewhere' });

  const value = await call('loci_graduate', {
    id: written.entry.id,
    text: '- 一条规则',
    why: '跨会话反复命中',
  });

  // The count is what makes the proposal checkable instead of an assertion.
  assert.ok(value.span.sessions >= 1);
  assert.equal(value.span.workspaces >= 2, true, 'hits from two workspaces should be visible in the proposal');
});

test('graduation refuses a proposal with no text', async (t) => {
  const { call } = harness(t);
  const written = await call('loci_record', boundary);
  await assert.rejects(() => call('loci_graduate', { id: written.entry.id, why: 'x' }), /text is required/);
});

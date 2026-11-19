import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * The path has to be legible in the tool result, not merely present in the JSON.
 *
 * A field that only exists in structured output the model never reads is not a feature — this project has already
 * shipped one of those (the `reconcile` line, returned but never rendered, so the protocol pointed at something
 * invisible). The whole value of provenance is that a reader can judge an entry without opening it, which requires the
 * path to be printed.
 */

const harness = (t) => {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = (sessionId) => ({
    agent: { session: { id: sessionId, header: { cwd: opened.home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  });
  return { ...opened, byName, exec };
};

test('a recall result prints where the memory came from', async (t) => {
  const { byName, exec } = harness(t);
  await byName.get('loci_record').execute(
    {
      class: 'episode',
      title: 'GitHub 认证失败',
      body: '清掉旧 token 后重新登录。',
      situation: 's',
      attempt: 'a',
      outcome: 'o',
      next: 'n',
      evidence: 'tool/call 9',
      sessionTitle: '排查代理端口',
    },
    exec('session-author'),
  );

  const result = await byName.get('loci_recall').execute({ query: 'GitHub 认证' }, exec('session-reader'));
  const text = byName.get('loci_recall').output.render({}, result)[0].text;

  assert.match(text, /from: /, 'the origin line must be rendered');
  // The session title is the single most useful part: it says what the memory was about without reading it.
  assert.match(text, /session「排查代理端口」/);
  assert.match(text, /agent「DeepSeek Harness /);
  // Leaf first, so the most specific fact leads.
  assert.ok(text.indexOf('session「') < text.indexOf('agent「'), 'the most specific place comes first');
});

test('an entry with no provenance prints no origin line rather than an empty one', async (t) => {
  const { store, byName, exec } = harness(t);
  // A memory written by a path that predates the tree. It must not grow a fabricated origin.
  store.write({
    kind: 'semantic',
    scope: 'global',
    scopeKey: 'global',
    scopeLabel: 'global',
    trustSource: 'user',
    title: '没有出身的记忆',
    body: '正文。',
  });

  const result = await byName.get('loci_recall').execute({ query: '没有出身的记忆' }, exec('session-reader'));
  const text = byName.get('loci_recall').output.render({}, result)[0].text;
  assert.doesNotMatch(text, /from: $/m, 'an empty origin must be omitted, not printed blank');
});

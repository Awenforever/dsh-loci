import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createIndexSection } from '../../src/host/inject/index-section.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * What the plugin puts into the prompt without being asked.
 *
 * Three modes, and the difference between them is the whole reason this file exists:
 *
 * - `off` must inject nothing. Before this test, `off` fell through to the index renderer and injected a *different*
 *   section — a switch that turns one thing off and another on is worse than having no switch.
 * - `index` must be the same bytes on two consecutive renders with an unchanged store. A section that changes per turn
 *   invalidates the entire prompt prefix cache, which was measured at 90% of steps under the old `slice` mode.
 * - `slice` is the v1 behaviour and must not be selected by default.
 */

function sectionFor(t, config) {
  const opened = openTestStore(t);
  const store = opened.store;
  for (let i = 0; i < 3; i += 1) {
    store.write({
      ...workspaceFields(opened.scopes),
      class: 'episode',
      trustSource: 'user',
      title: `事实 ${i}`,
      body: `这是第 ${i} 条。`,
    });
  }
  const section = createIndexSection({
    store,
    config: (key) => config[key],
    log: undefined,
    resolveContext: () => ({
      sessionId: 'session-section',
      scopeKey: opened.scopes.workspace,
      cwd: opened.home,
      scopeKeys: [opened.scopes.workspace],
      scopeLabel: 'workspace:test',
      lastUserText: undefined,
    }),
  });
  return section;
}

const assembly = { agent: { session: { id: 'session-section', header: { cwd: 'C:/x' } } } };

test('off injects nothing at all', (t) => {
  const section = sectionFor(t, { recallMode: 'off' });
  const text = typeof section.text === 'function' ? section.text(assembly) : section.text;
  assert.equal(text, '', 'off must mean no section, not a different section');
});

test('index mode renders the same bytes twice while the store is unchanged', (t) => {
  const section = sectionFor(t, {
    recallMode: 'index',
    sectionMaxBytes: 4000,
    rulesMaxBytes: 1200,
    indexMaxEntries: 200,
    indexLineMaxChars: 120,
    includeGlobal: true,
    injectPendingNotice: true,
  });
  const render = () => (typeof section.text === 'function' ? section.text(assembly) : section.text);

  const first = render();
  const second = render();
  // The prefix cache only pays off if the bytes before the variable part stay identical. Counting and dates are what
  // used to break this; they are part of the store state, not of the request, so they must be stable across turns.
  assert.equal(second, first, 'a static section must not change between two renders of the same state');
  assert.ok(first.length > 0, 'index mode should render something');
});

test('the installed default is not the per-turn slice', () => {
  // `slice` injects a synthetic user message from `agent/pre-step`. It stays reachable for comparison, but a default
  // that selects it would put back the behaviour the design removed and the measurement condemned.
  return import('../../src/host/config.js').then(({ DEFAULTS }) => {
    assert.notEqual(DEFAULTS.recallMode, 'slice', 'slice must not be the default');
    assert.ok(['off', 'index'].includes(DEFAULTS.recallMode));
  });
});

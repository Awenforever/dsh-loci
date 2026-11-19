import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * How much trust a freshly recorded entry starts with.
 *
 * After the capture layer was deleted, nothing grounds a model-written entry: no quote is checked against a transcript,
 * so the old rule made *everything* a candidate. A store that records nothing usable until a person clicks each row is
 * how this product stalled the first time — thirteen captured candidates review could never promote, and one entry ever
 * reached a prompt.
 *
 * The distinction that survives is consequences, which is what the class names:
 *
 *   episode   — "this happened, here is where". Informs one recall. Starts verified.
 *   boundary  — changes what every future turn may do. Waits for a person.
 *   procedure — changes what every future turn will do. Waits for a person.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-trust', header: { cwd: opened.home } } },
    signal: { aborted: false },
  };
  return { ...opened, call: (name, args) => byName.get(name).execute(args, exec) };
}

const base = {
  title: '一条记录',
  body: '内容。',
};

test('an episode is recorded as testimony and is usable immediately', async (t) => {
  const { call } = harness(t);
  const result = await call('loci_record', {
    ...base,
    class: 'episode',
    situation: '在做某件事',
    attempt: '先试了 A',
    outcome: 'A 失败了',
    next: '改用 B',
    evidence: 'tool/call 42',
  });

  // An episode reports what happened and carries the evidence with it. A wrong one misleads a single recall; it does
  // not change what anything is allowed to do.
  assert.equal(result.entry.status, 'verified', 'an episode with evidence should not need a click to be usable');
});

test('a boundary waits for a person, because it changes what every turn may do', async (t) => {
  const { call } = harness(t);
  const result = await call('loci_record', {
    ...base,
    class: 'boundary',
    constraint: 'must not overwrite node_modules',
    evidence: '覆盖后页面仍是旧代码',
  });

  assert.equal(result.entry.status, 'candidate');
});

test('a procedure waits too, because it changes what every turn will do', async (t) => {
  const { call } = harness(t);
  const result = await call('loci_record', {
    ...base,
    class: 'procedure',
    goal: '截图',
    steps: ['a', 'b'],
    outcomeKey: '一张 png',
    verifyCmd: 'node shot.mjs',
  });

  assert.equal(result.entry.status, 'candidate');
});

test('a caller can still override the default explicitly', async (t) => {
  const { store, call } = harness(t);
  const result = await call('loci_record', {
    ...base,
    class: 'boundary',
    constraint: 'must not do X',
    evidence: '一次观测',
  });

  // A person approving in the panel sets the status explicitly; that must win over the class default.
  store.setTrust(result.entry.id, 'verified');
  assert.equal(store.get(result.entry.id).entry.status, 'verified');
});

test('a legacy write without a class keeps the old behaviour', async (t) => {
  const { store, scopes } = harness(t);
  // Importers, the CLI and the panel do not pass a class. Changing their trust semantics by default would be a silent
  // behaviour change for every caller that predates the class column.
  const entry = store.write({
    kind: 'semantic',
    scope: 'global',
    scopeKey: 'global',
    scopeLabel: 'global',
    trustSource: 'tool',
    title: '一条工具写入',
    body: '内容。',
  }).entry;

  assert.equal(entry.status, 'candidate', 'no class means the old quote-gate behaviour, which yields candidate');
  void scopes;
});

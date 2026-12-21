import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runDoctor } from '../../src/host/doctor.js';
import { DEFAULTS } from '../../src/host/config.js';
import { openTestStore } from '../helpers.mjs';

/**
 * `doctor` must answer "is memory actually reaching the model", not only "is data on disk".
 *
 * That question used to need a hand-written diagnostic script, and the answer it produced the
 * first time was uncomfortable: 14 entries stored, one verified, and a review queue that could
 * never be filled because every capture is an episodic session summary.
 */

const config = (key) => DEFAULTS[key];

function run(store, paths) {
  return runDoctor({ store, paths, config, engines: undefined, hostVersion: undefined, pluginVersion: '3.9.0' });
}

const row = (report, name) => report.checks.find((check) => check.name === name);

test('with no assembly yet it says so instead of pretending', (t) => {
  const { store, paths } = openTestStore(t);
  const injection = row(run(store, paths), 'injection');
  assert.ok(injection !== undefined, 'the row must exist');
  assert.equal(injection.status, 'ok');
  assert.match(injection.detail, /nothing active yet|no prompt assembly recorded/);
});

test('a stale injection record is reported as history, not as a fault', (t) => {
  const { store, paths } = openTestStore(t);
  // Builds before 8.0.0 recorded every prompt assembly. Those rows are still in the audit history, and the doctor should
  // read them as "this is what used to happen" rather than as advice to restore the behaviour.
  store.recordInjection({
    sessionId: 'session-doctor',
    scopeKey: 'workspace:abc',
    cwd: 'C:/work/project',
    bytes: 323,
    listed: 1,
    hidden: 0,
    ts: Date.now(),
  });
  const injection = row(run(store, paths), 'injection');
  assert.equal(injection.status, 'ok', 'a past injection is not a current problem');
  assert.match(injection.detail, /injection is off by design/);
  assert.match(injection.detail, /323 bytes/);
});

test('verified entries and no assembly is the designed state, not a fault', (t) => {
  const { store, paths } = openTestStore(t);
  store.write({ class: 'boundary', scope: 'global', scopeKey: 'global:', trustSource: 'user', title: '一条规则', body: '正文。' });
  const injection = row(run(store, paths), 'injection');
  // This assertion used to be its own inverse. It was right when a prompt section was supposed to fill every turn; now an
  // empty section is what "injection is off by design" means.
  assert.equal(injection.status, 'ok');
  assert.match(injection.detail, /injection is off by design/);
  assert.match(injection.detail, /active entr(y|ies) available to loci_recall/);
});


test('a reviewable candidate does not trigger the dead-end warning', (t) => {
  const { store, paths } = openTestStore(t);
  store.write(
    {
      class: 'procedure',
      scope: 'session',
      scopeKey: 'session:x',
      scopeLabel: 'session x',
      title: 'Rollback window is thirty minutes',
      body: 'Decide within thirty minutes or escalate.',
      status: 'active',
    },
    { actor: 'user' },
  );
  const queue = row(run(store, paths), 'review queue');
  assert.equal(queue, undefined, 'a procedural candidate is reviewable, so there is no dead end');
});

test('doctor no longer emits a vacuous dead-end / candidate warning: every class is listable and the queue is retired', (t) => {
  const { store, paths } = openTestStore(t);
  store.write({ class: 'episode', scope: 'global', scopeKey: 'global:', trustSource: 'tool', title: '一条经过', body: '正文。' });
  store.write({ class: 'boundary', scope: 'global', scopeKey: 'global:', trustSource: 'user', title: '一条边界', body: '正文。' });
  store.write({ class: 'procedure', scope: 'global', scopeKey: 'global:', trustSource: 'user', title: '一条流程', body: '正文。' });
  const report = run(store, paths);
  assert.equal(report.checks.some((c) => c.name === 'dead end'), false, 'the retired dead-end check is gone');
  for (const check of report.checks) {
    assert.equal(/candidate|dead end|review queue/.test(check.detail), false, `no retired queue wording in "${check.name}": ${check.detail}`);
  }
  const injection = row(report, 'injection');
  assert.match(injection.detail, /3 active entries available to loci_recall/);
});

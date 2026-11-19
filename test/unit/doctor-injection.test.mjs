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
  assert.match(injection.detail, /nothing verified yet|no prompt assembly recorded/);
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
  store.write({ kind: 'rule', scope: 'global', scopeKey: 'global:', trustSource: 'user', title: '一条规则', body: '正文。' });
  const injection = row(run(store, paths), 'injection');
  // This assertion used to be its own inverse. It was right when a prompt section was supposed to fill every turn; now an
  // empty section is what "injection is off by design" means.
  assert.equal(injection.status, 'ok');
  assert.match(injection.detail, /injection is off by design/);
  assert.match(injection.detail, /verified entr(y|ies) available to loci_recall/);
});

test('a candidate in a kind the panel cannot list is named as a dead end', (t) => {
  const { store, paths } = openTestStore(t);
  // A quarantined row of a kind the Archive tab does not list: nothing in the UI can reach it, which is the dead end this
  // row exists to name. `working` is exactly that kind.
  const entry = store.write({
    kind: 'working',
    scope: 'session',
    scopeKey: 'session:dead-end',
    trustSource: 'tool',
    title: '无从处置的草稿',
    body: '正文。',
  }).entry;
  store.setTrust(entry.id, 'candidate', { actor: 'panel' });
  const deadEnd = row(run(store, paths), 'dead end');
  assert.ok(deadEnd !== undefined, 'the row must exist when there is a stuck candidate');
  assert.match(deadEnd.detail, /1 candidate/);
});

test('a reviewable candidate does not trigger the dead-end warning', (t) => {
  const { store, paths } = openTestStore(t);
  store.write(
    {
      kind: 'procedural',
      scope: 'session',
      scopeKey: 'session:x',
      scopeLabel: 'session x',
      title: 'Rollback window is thirty minutes',
      body: 'Decide within thirty minutes or escalate.',
      status: 'disputed',
    },
    { actor: 'user' },
  );
  const queue = row(run(store, paths), 'review queue');
  assert.equal(queue, undefined, 'a procedural candidate is reviewable, so there is no dead end');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 70 — boundary algebra gets its operator entry: `dsh-loci boundary-op <op> --input '<json>'` (also
 * `--input-file <path>` / `--input -` from stdin, optional `--reason` override and `--json`). It wraps the same
 * `applyBoundaryOperation` the HTTP route uses, so content comes from the caller, every operation needs a non-empty
 * reason, and all validation/atomicity rules are the store's. Usage errors exit 2; operation/validation errors exit 1.
 */
const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function run(args, options = {}) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    ...options,
  });
}

function freshBoundary(t, title = 'boundary algebra cli fixture') {
  const home = mkdtempSync(join(tmpdir(), 'loci-boundary-op-cli-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.28' });
  const scopes = resolveScopes({ sessionId: 'cli-boundary-op', cwd: home });
  const entry = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool',
    title, body: 'Ask the operator before any production write; this is the boundary-algebra CLI fixture.',
    whenCondition: 'must not write production without operator approval', strength: 'hard', evidence: { quote: 'observed in a test' },
    status: 'active',
  }).entry;
  store.close();
  return { home, id: entry.id };
}

function reopen(home) {
  const memoryRoot = join(home, 'memory', 'loci');
  return new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.28' });
}

test('boundary-op CLI: relax with a JSON payload prints structured views; --reason overrides; stdin and --input-file work; retire archives reversibly', (t) => {
  const { home, id } = freshBoundary(t);
  const payload = { id, strength: 'soft', addExceptions: ['read-only dashboards', 'staging replica'], reason: 'read paths and staging are legitimate' };
  const relaxed = run(['boundary-op', 'relax', '--home', home, '--input', JSON.stringify(payload), '--json']);
  assert.equal(relaxed.status, 0, relaxed.stderr);
  const out = JSON.parse(relaxed.stdout);
  assert.equal(out.op, 'relax');
  assert.equal(out.id, id);
  assert.deepEqual(out.archived, []);
  assert.equal(out.entry.id, id);
  assert.equal(out.entry.revision, 2);
  assert.equal(out.entry.strength, 'soft');
  assert.deepEqual(out.entry.exceptions, ['read-only dashboards', 'staging replica']);
  assert.equal(out.entry.constraint, 'must not write production without operator approval');
  assert.equal(out.entry.archived, false);
  assert.equal(out.entry.lineage.derivedFromBoundary, id);
  assert.equal(out.entry.lineage.operation, 'boundary-algebra');

  // Human output for tighten; the reason comes from --reason instead of the payload, and --input-file supplies JSON.
  const payloadFile = join(home, 'tighten.json');
  writeFileSync(payloadFile, JSON.stringify({ id, strength: 'hard', removeExceptions: ['staging replica'] }), 'utf8');
  const tightened = run(['boundary-op', 'tighten', '--home', home, '--input-file', payloadFile, '--reason', 'staging now needs the rule too']);
  assert.equal(tightened.status, 0, tightened.stderr);
  assert.match(tightened.stdout, new RegExp(`^boundary-op tighten · ${id} · archived none`));
  assert.match(tightened.stdout, /strength hard/);
  assert.match(tightened.stdout, /exceptions: read-only dashboards/);
  assert.equal(tightened.stdout.includes('staging replica'), false, 'the removed exception is gone');
  let reopened = reopen(home);
  let current = reopened.get(id).entry;
  assert.equal(current.revision, 3);
  assert.equal(current.strength, 'hard');
  assert.deepEqual(current.exceptions, ['read-only dashboards']);
  assert.equal(current.lineage.derivedFromBoundary, id);
  reopened.close();

  // Retire from stdin (--input -): archive is reversible and the human output says archived none? No: retired id listed.
  const retired = run(['boundary-op', 'retire', '--home', home, '--input', '-'], { input: JSON.stringify({ id, reason: 'no longer needed' }) });
  assert.equal(retired.status, 0, retired.stderr);
  assert.match(retired.stdout, new RegExp(`^boundary-op retire · ${id} · archived ${id}`));
  assert.match(retired.stdout, /strength hard · archived/);
  reopened = reopen(home);
  current = reopened.get(id).entry;
  assert.notEqual(current.archivedAt, null);
  assert.equal(current.status, 'active', 'retire uses archive, not deletion');
  // A retired (archived) boundary is refused by the operation itself until it is restored; exit code 1.
  const again = run(['boundary-op', 'retire', '--home', home, '--input', JSON.stringify({ id, reason: 'twice' })]);
  assert.equal(again.status, 1);
  assert.match(again.stderr, /boundary-op failed: .*is archived; restore it before changing it with boundary algebra/);
  reopened.close();
});

test('boundary-op CLI: multi-entry split creates children with lineage and archives the parent in one call; --json returns both views', (t) => {
  const { home, id } = freshBoundary(t, 'boundary algebra cli split parent');
  const payload = {
    id,
    reason: 'split by environment',
    children: [
      { title: 'staging rule', body: 'Staging writes need a peer review.', constraint: 'staging writes need review', strength: 'soft' },
      { title: 'production rule', body: 'Production writes need the operator.', constraint: 'production writes need the operator', strength: 'hard' },
    ],
  };
  const split = run(['boundary-op', 'split', '--home', home, '--input', JSON.stringify(payload), '--json']);
  assert.equal(split.status, 0, split.stderr);
  const out = JSON.parse(split.stdout);
  assert.equal(out.op, 'split');
  assert.equal(out.id, id);
  assert.deepEqual(out.archived, [id]);
  assert.equal(out.created.length, 2);
  assert.deepEqual(out.entries.map((entry) => entry.id), out.created);
  assert.deepEqual(out.entries.map((entry) => entry.strength), ['soft', 'hard']);
  assert.ok(out.entries.every((entry) => entry.lineage.splitFrom === id));
  const store = reopen(home);
  assert.notEqual(store.get(id).entry.archivedAt, null, 'the parent is archived');
  for (const childId of out.created) assert.equal(store.get(childId).entry.status, 'active');
  store.close();
});

test('boundary-op CLI: usage errors exit 2 (unknown op, missing input, malformed JSON, non-object) and validation errors exit 1', (t) => {
  const { home, id } = freshBoundary(t, 'boundary algebra cli errors');
  const help = run(['help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('boundary-op <op>'), 'help lists the new operator command');
  for (const op of ['synthesize', 'split', 'relax', 'tighten', 'merge', 'resolve', 'retire']) assert.ok(help.stdout.includes(op), op);

  const unknown = run(['boundary-op', 'explode', '--home', home, '--input', '{}']);
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /usage: dsh-loci boundary-op <synthesize\|split\|relax\|tighten\|merge\|resolve\|retire>/);
  assert.match(unknown.stderr, /unknown boundary operation: explode/);

  const missing = run(['boundary-op', 'relax', '--home', home]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /usage: dsh-loci boundary-op/);

  const malformed = run(['boundary-op', 'relax', '--home', home, '--input', '{"id":']);
  assert.equal(malformed.status, 2);
  assert.match(malformed.stderr, /invalid JSON input/);

  const arrayPayload = run(['boundary-op', 'relax', '--home', home, '--input', '[1,2]']);
  assert.equal(arrayPayload.status, 2);
  assert.match(arrayPayload.stderr, /input must be a JSON object/);

  const noFile = run(['boundary-op', 'relax', '--home', home, '--input-file', join(home, 'missing.json')]);
  assert.equal(noFile.status, 2);
  assert.match(noFile.stderr, /cannot read input/);

  // A well-formed payload that the operation rejects: exit 1, the store message is shown, nothing changed.
  const noReason = run(['boundary-op', 'relax', '--home', home, '--input', JSON.stringify({ id, strength: 'soft' }), '--json']);
  assert.equal(noReason.status, 1);
  const noReasonJson = JSON.parse(noReason.stdout);
  assert.equal(noReasonJson.op, 'relax');
  assert.match(noReasonJson.error, /boundary operation requires a non-empty reason/);
  // A second boundary: relax to soft succeeds, then relax to hard is refused (relax cannot raise strength).
  const second = freshBoundary(t, 'boundary algebra cli errors two');
  const weakened = run(['boundary-op', 'relax', '--home', second.home, '--input', JSON.stringify({ id: second.id, strength: 'soft', reason: 'weaken first' })]);
  assert.equal(weakened.status, 0, weakened.stderr);
  const raising = run(['boundary-op', 'relax', '--home', second.home, '--input', JSON.stringify({ id: second.id, strength: 'hard', reason: 'not really a relax' })]);
  assert.equal(raising.status, 1);
  assert.match(raising.stderr, /relax cannot raise strength; use tighten/);
  const nonBoundary = run(['boundary-op', 'retire', '--home', home, '--input', JSON.stringify({ id: 'm_does_not_exist', reason: 'x' })]);
  assert.equal(nonBoundary.status, 1);
  assert.match(nonBoundary.stderr, /boundary-op failed:/);
  const store = reopen(home);
  const untouched = store.get(id).entry;
  assert.equal(untouched.revision, 1, 'refused operations wrote nothing');
  assert.equal(untouched.strength, 'hard');
  assert.equal(untouched.archivedAt, null);
  store.close();
  const secondStore = reopen(second.home);
  const stillSoft = secondStore.get(second.id).entry;
  assert.equal(stillSoft.revision, 2, 'the refused raise wrote no revision');
  assert.equal(stillSoft.strength, 'soft');
  secondStore.close();
});

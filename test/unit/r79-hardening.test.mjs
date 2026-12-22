import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 79 (8.6.36) — reviewer-r78 N4: one exception is one line of text. The panel edits exceptions as a textarea (one
 * per line) and splits on line breaks, so a stored exception containing a line break could never round-trip — it
 * silently became two exceptions on the next submit. The single normalizer every boundary operation uses now refuses
 * line breaks with a readable message instead of keeping a value the operator cannot see or edit faithfully.
 */
const repo = join(import.meta.dirname, '..', '..');
const cli = join(repo, 'scripts', 'cli.mjs');
const MESSAGE = 'exceptions must be single-line strings; pass one exception per array item';

function boundary(store, scopes, overrides = {}) {
  return store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    title: overrides.title ?? 'never delete production data',
    body: overrides.body ?? 'Ask the operator and verify the backup before any production deletion.',
    whenCondition: overrides.constraint ?? 'must not delete production data without operator approval',
    strength: overrides.strength ?? 'hard',
    exceptions: overrides.exceptions ?? [],
    evidence: { quote: 'operator observed a near miss' },
    trustSource: 'tool',
    status: 'active',
  }).entry;
}

test('embedded line breaks in exceptions are refused by every boundary operation that normalizes exceptions, and nothing is written', (t) => {
  const { store, scopes } = openTestStore(t);
  const a = boundary(store, scopes, { title: 'rule a' });
  const b = boundary(store, scopes, { title: 'rule b' });
  const c = boundary(store, scopes, { title: 'rule c' });

  for (const bad of ['line1\nline2', 'line1\r\nline2', 'line1\rline2', 'trailing\n']) {
    assert.throws(
      () => applyBoundaryOperation(store, 'relax', { id: a.id, exceptions: [bad], reason: 'multi-line exceptions' }),
      (error) => error.message === MESSAGE,
      `exceptions list containing ${JSON.stringify(bad)} must be refused`,
    );
    assert.throws(
      () => applyBoundaryOperation(store, 'relax', { id: a.id, strength: 'soft', addExceptions: ['single line', bad], reason: 'multi-line addition' }),
      (error) => error.message === MESSAGE,
    );
    assert.throws(
      () => applyBoundaryOperation(store, 'tighten', { id: a.id, removeExceptions: [bad], reason: 'multi-line removal probe' }),
      (error) => error.message === MESSAGE,
    );
  }
  assert.equal(store.get(a.id).entry.revision, 1, 'no refused relax/tighten wrote a revision');
  assert.equal(store.get(a.id).entry.strength, 'hard');
  assert.deepEqual(store.get(a.id).entry.exceptions, []);

  // merge patch, synthesize child and split children all go through the same normalizer and leave sources untouched.
  assert.throws(
    () => applyBoundaryOperation(store, 'merge', { targetId: a.id, sourceIds: [b.id], exceptions: ['merged\nmulti-line'], reason: 'merge multi-line' }),
    (error) => error.message === MESSAGE,
  );
  assert.equal(store.get(a.id).entry.revision, 1);
  assert.equal(store.get(b.id).entry.status, 'active', 'a refused merge does not supersede its source');
  assert.throws(
    () => applyBoundaryOperation(store, 'synthesize', { sourceIds: [b.id, c.id], boundary: { title: 'child', body: 'child body', constraint: 'must keep child', exceptions: ['child\nmulti-line'] }, reason: 'synthesize multi-line' }),
    (error) => error.message === MESSAGE,
  );
  assert.equal(store.get(b.id).entry.status, 'active');
  assert.equal(store.get(c.id).entry.status, 'active');
  assert.throws(
    () => applyBoundaryOperation(store, 'split', { id: c.id, children: [{ title: 'kid one', body: 'kid one body', constraint: 'must keep kid one', exceptions: ['kid\nmulti-line'] }, { title: 'kid two', body: 'kid two body', constraint: 'must keep kid two' }], reason: 'split multi-line' }),
    (error) => error.message === MESSAGE,
  );
  assert.equal(store.get(c.id).entry.status, 'active', 'a refused split leaves the parent live');
  assert.equal(store.get(c.id).entry.revision, 1);
  // resolve patch.
  const d = boundary(store, scopes, { title: 'rule d' });
  assert.throws(
    () => applyBoundaryOperation(store, 'resolve', { winnerId: a.id, loserIds: [d.id], exceptions: ['resolved\nmulti-line'], reason: 'resolve multi-line' }),
    (error) => error.message === MESSAGE,
  );
  assert.equal(store.get(d.id).entry.status, 'active');
  assert.equal(store.get(a.id).entry.revision, 1);

  // Single-line values still work and are trimmed / de-duplicated exactly as before.
  const relaxed = applyBoundaryOperation(store, 'relax', { id: a.id, strength: 'soft', exceptions: ['  keep me  ', 'keep me', 'second one'], reason: 'valid single-line list' });
  assert.equal(relaxed.entry.revision, 2);
  assert.equal(relaxed.entry.strength, 'soft');
  assert.deepEqual(relaxed.entry.exceptions, ['keep me', 'second one']);
  const tightened = applyBoundaryOperation(store, 'tighten', { id: a.id, strength: 'hard', removeExceptions: ['second one'], reason: 'narrow again' });
  assert.equal(tightened.entry.revision, 3);
  assert.deepEqual(tightened.entry.exceptions, ['keep me']);
});

test('CLI boundary-op refuses a JSON payload whose exception contains a newline, with the readable message and exit 1', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r79-multiline-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.36' });
  const scopes = { workspace: 'workspace:r79', global: 'global:' };
  const b = store.write({ scope: 'workspace', scopeKey: 'workspace:r79', scopeLabel: 'r79', class: 'boundary', trustSource: 'tool', status: 'active', strength: 'hard', exceptions: [], evidence: { quote: 'observed' }, title: 'cli rule', body: 'cli body', whenCondition: 'must keep cli rule' }).entry;
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 });

  const refused = run(['boundary-op', 'relax', '--home', home, '--json', '--reason', 'cli multiline probe', '--input', JSON.stringify({ id: b.id, strength: 'soft', exceptions: ['multi\nline exception'] })]);
  assert.equal(refused.status, 1, refused.stdout + refused.stderr);
  assert.equal(JSON.parse(refused.stdout).error, MESSAGE);

  const after = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.36' });
  assert.equal(after.get(b.id).entry.revision, 1, 'the refused CLI call wrote nothing');
  assert.equal(after.get(b.id).entry.strength, 'hard');
  after.close();

  const accepted = run(['boundary-op', 'relax', '--home', home, '--json', '--reason', 'cli single-line ok', '--input', JSON.stringify({ id: b.id, strength: 'soft', exceptions: ['multi line exception is fine on one line'] })]);
  assert.equal(accepted.status, 0, accepted.stdout + accepted.stderr);
  const out = JSON.parse(accepted.stdout);
  assert.equal(out.entry.revision, 2);
  assert.deepEqual(out.entry.exceptions, ['multi line exception is fine on one line']);
});

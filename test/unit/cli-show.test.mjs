import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { applyBoundaryOperation } from '../../src/host/store/boundary-algebra.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 80 — `dsh-loci show <id>`: read-only full view of one entry by id (body, class fields, evidence, lineage,
 * revision history), the operator counterpart of the model's loci_get and the panel detail view. `--rev N` reads a
 * stored revision, `--as-of <iso>` asks what was current at an instant (same strict parser and temporal predicate as
 * search --as-of / loci_get); the two are mutually exclusive. It never executes verifyCmd and never counts as usage.
 */
const repo = join(import.meta.dirname, '..', '..');
const cli = join(repo, 'scripts', 'cli.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function run(args, home) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { encoding: 'utf8', timeout: 60_000 });
}

test('dsh-loci show renders one entry in full, picks revisions with --rev, answers --as-of and never runs verifyCmd', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-show-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.38' });
  const scopes = resolveScopes({ sessionId: 'cli-show-test', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a test' } };
  const marker = join(home, 'verify-marker.txt').replace(/\\/g, '/');
  const verifyCmd = `node -e "require('fs').writeFileSync('${marker}','ran')"`;
  const proc = store.write({ ...fields, class: 'procedure', title: 'Show fixture procedure', body: 'Original body text', goal: 'demo goal', whenCondition: 'when demo', outcomeKey: 'demo done', steps: ['one step', 'two step'], verifyCmd, status: 'active' }).entry;
  await sleep(45);
  const tMid = Date.now();
  await sleep(45);
  store.update(proc.id, { title: 'Show fixture procedure', body: 'Updated body text', change: 'wording', revisionReason: 'clarify body' });
  const boundary = store.write({ ...fields, class: 'boundary', title: 'Show fixture boundary', body: 'Boundary body', whenCondition: 'never deploy on fridays', strength: 'hard', exceptions: ['hotfix'], status: 'active' }).entry;
  applyBoundaryOperation(store, 'relax', { id: boundary.id, strength: 'soft', addExceptions: ['read-only analysis'], reason: 'allow read-only' });
  const archived = store.write({ ...fields, class: 'episode', title: 'Show fixture archived episode', body: 'Archived body', status: 'active' }).entry;
  store.archive(archived.id, true, { actor: 'cli', reason: 'show test' });
  const forgotten = store.write({ ...fields, class: 'episode', title: 'Show fixture forgotten episode', body: 'Forgotten body', status: 'active' }).entry;
  store.forget(forgotten.id, { mode: 'soft', reason: 'show test' });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // --- default human view of the current head of a procedure ---
  const current = run(['show', proc.id], home);
  assert.equal(current.status, 0, current.stderr);
  assert.ok(current.stdout.includes(`${proc.id}@2 · procedure · active · workspace:${scopes.labels.workspace}`), current.stdout);
  assert.ok(current.stdout.includes('title: Show fixture procedure'));
  assert.ok(current.stdout.includes('Updated body text'));
  assert.ok(current.stdout.includes('goal: demo goal'));
  assert.ok(current.stdout.includes('outcome key: demo done'));
  assert.ok(current.stdout.includes('step 1: one step') && current.stdout.includes('step 2: two step'));
  assert.ok(current.stdout.includes(`verify (not run yet): ${verifyCmd}`), 'verifyCmd is shown as not-run text');
  assert.ok(current.stdout.includes('evidence: "observed in a test"'));
  assert.ok(current.stdout.includes('history: 2 revisions'));
  assert.ok(current.stdout.includes(`- r1 superseded`) && current.stdout.includes(`- r2 active`));
  assert.equal(current.stdout.includes('Original body text'), false, 'only the selected revision body is printed');
  assert.equal(existsSync(marker), false, 'show must never execute the stored verifyCmd');

  // --- --rev N reads that stored revision ---
  const first = run(['show', proc.id, '--rev', '1'], home);
  assert.equal(first.status, 0, first.stderr);
  assert.ok(first.stdout.includes(`${proc.id}@1 · procedure · superseded`), first.stdout);
  assert.ok(first.stdout.includes('Original body text'));
  assert.equal(first.stdout.includes('Updated body text'), false);
  // Flags may come before the command; JSON carries entry + history only (no asOf key for a present read).
  const firstJson = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, '--json', 'show', proc.id, '--home', home, '--rev', '1'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(firstJson.status, 0, firstJson.stderr);
  const firstValue = JSON.parse(firstJson.stdout);
  assert.deepEqual(Object.keys(firstValue).sort(), ['entry', 'history']);
  assert.equal(firstValue.entry.revision, 1);
  assert.equal(firstValue.entry.body, 'Original body text');
  assert.equal(firstValue.entry.goal, 'demo goal');
  assert.deepEqual(firstValue.entry.steps, ['one step', 'two step']);
  assert.equal(firstValue.history.length, 2);
  assert.equal(firstValue.history[1].revision, 2);

  // --- --as-of asks what was current at an instant ---
  const midIso = new Date(tMid).toISOString();
  const past = run(['show', proc.id, '--as-of', midIso], home);
  assert.equal(past.status, 0, past.stderr);
  assert.ok(past.stdout.includes(`${proc.id}@1 · procedure · active`) === false, 'as-of rev 1 is historical: it was current then, its stored status is superseded later');
  assert.ok(past.stdout.includes(`${proc.id}@1 · procedure · superseded later`), past.stdout);
  assert.ok(past.stdout.includes(`as of ${midIso}`));
  assert.ok(past.stdout.includes('Original body text'));
  const futureIso = new Date(Date.now() + 60_000).toISOString();
  const future = run(['show', proc.id, '--as-of', futureIso, '--json'], home);
  assert.equal(future.status, 0, future.stderr);
  const futureValue = JSON.parse(future.stdout);
  assert.equal(futureValue.entry.revision, 2);
  assert.equal(futureValue.asOf, Date.parse(futureIso));
  assert.equal(futureValue.entry.body, 'Updated body text');
  const pastJson = run(['show', proc.id, '--as-of', midIso, '--json'], home);
  const pastValue = JSON.parse(pastJson.stdout);
  assert.equal(pastValue.entry.revision, 1);
  assert.equal(pastValue.asOf, tMid);
  // Before the entry existed there is no current revision: an answer, not a crash.
  const longAgo = run(['show', proc.id, '--as-of', '2000-01-01'], home);
  assert.equal(longAgo.status, 0, longAgo.stderr);
  assert.equal(longAgo.stdout.trim(), `no revision of ${proc.id} was current at 2000-01-01T00:00:00.000Z`);
  const longAgoJson = run(['show', proc.id, '--as-of', '2000-01-01T00:00:00Z', '--json'], home);
  const longAgoValue = JSON.parse(longAgoJson.stdout);
  assert.equal(longAgoValue.entry, null);
  assert.deepEqual(longAgoValue.history, []);
  assert.equal(longAgoValue.asOf, Date.parse('2000-01-01T00:00:00Z'));

  // --- boundary fields: strength, explicit exception lines, lineage, history arrow ---
  const boundaryView = run(['show', boundary.id], home);
  assert.equal(boundaryView.status, 0, boundaryView.stderr);
  assert.ok(boundaryView.stdout.includes(`${boundary.id}@2 · boundary · active`), boundaryView.stdout);
  assert.ok(boundaryView.stdout.includes('strength: soft'));
  assert.ok(boundaryView.stdout.includes('exception: "hotfix"') && boundaryView.stdout.includes('exception: "read-only analysis"'));
  assert.ok(boundaryView.stdout.includes('lineage: {') && boundaryView.stdout.includes('"operation":"boundary-algebra"'), boundaryView.stdout);
  assert.ok(boundaryView.stdout.includes(`- r1 superseded`) && boundaryView.stdout.includes(`→ ${boundary.id}@2`), boundaryView.stdout);

  // --- archived and forgotten entries are still readable by id, with their dates named ---
  const archivedView = run(['show', archived.id, '--json'], home);
  const archivedValue = JSON.parse(archivedView.stdout);
  assert.equal(archivedValue.entry.status, 'active');
  assert.equal(typeof archivedValue.entry.archivedAt, 'number');
  const archivedHuman = run(['show', archived.id], home);
  assert.ok(archivedHuman.stdout.includes('archived: 20'), archivedHuman.stdout);
  const forgottenHuman = run(['show', forgotten.id], home);
  assert.equal(forgottenHuman.status, 0, forgottenHuman.stderr);
  assert.ok(forgottenHuman.stdout.includes(`${forgotten.id}@1 · episode · deleted`), forgottenHuman.stdout);
  assert.ok(forgottenHuman.stdout.includes('deleted: 20'), forgottenHuman.stdout);
  assert.ok(forgottenHuman.stdout.includes('Forgotten body'));

  // --- usage errors exit 2; unknown id exits 1 ---
  const noId = run(['show'], home);
  assert.equal(noId.status, 2);
  assert.ok(noId.stderr.includes('usage: dsh-loci show <id> [--rev <n>] [--as-of <iso>] [--json]'));
  for (const badRev of ['0', 'abc', '1.5', '-1']) {
    const r = run(['show', proc.id, '--rev', badRev], home);
    assert.equal(r.status, 2, `${badRev}: ${r.stdout} ${r.stderr}`);
    assert.ok(r.stderr.includes('--rev must be a positive integer'), r.stderr);
  }
  const badAsOf = run(['show', proc.id, '--as-of', 'not-a-date'], home);
  assert.equal(badAsOf.status, 2);
  assert.ok(badAsOf.stderr.includes('--as-of must be an ISO 8601 date or timestamp'));
  const both = run(['show', proc.id, '--rev', '1', '--as-of', midIso], home);
  assert.equal(both.status, 2);
  assert.ok(both.stderr.includes('pass either --rev or --as-of, not both'));
  const unknown = run(['show', 'm_does_not_exist'], home);
  assert.equal(unknown.status, 1);
  assert.ok(unknown.stderr.startsWith('show failed: '), unknown.stderr);
  assert.equal(unknown.stdout, '');
  const unknownJson = run(['show', 'm_does_not_exist', '--json'], home);
  assert.equal(unknownJson.status, 1);
  const unknownValue = JSON.parse(unknownJson.stdout);
  assert.equal(unknownValue.id, 'm_does_not_exist');
  assert.equal(typeof unknownValue.error, 'string');
});

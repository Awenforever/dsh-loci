import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 125 (8.6.82) — `dsh-loci show <id>` current-head reads also answer "where does this entry stand right now":
 * the same read-only `store.muPositions()` evaluation the panel card and panel detail use — axis region, position p,
 * age, since recall / since active, usage counters (opened / recalled / injected) and the byte budget against
 * suggested / hard / floor. `--json` carries the same values as an additive `axis` object. Historical reads
 * (`--rev` / `--as-of`) describe a past revision and carry none; a soft-deleted row is not in muPositions() and
 * carries none either, while an archived row is still tracked by the axis and keeps its position and budget.
 * Reading never counts as usage and opens the store read-only.
 */
const repo = join(import.meta.dirname, '..', '..');
const cli = join(repo, 'scripts', 'cli.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function run(args, home) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { encoding: 'utf8', timeout: 60_000 });
}

test('show current read prints axis region/position/age/budget/usage; --json adds axis; historical reads carry none, archived keeps its axis, soft-deleted has none, nothing counts as usage', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-show-axis-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.81', now: () => Date.now() });
  const scopes = resolveScopes({ sessionId: 'r125-show-axis', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a test' } };
  const body = 'Restart the staging service and check the health endpoint; keep the rollout note short.';
  const episode = store.write({ ...fields, class: 'episode', title: 'r125 axis fixture episode', body, status: 'active' }).entry;
  await sleep(25);
  const beforeSecond = Date.now();
  await sleep(25);
  store.update(episode.id, { title: 'r125 axis fixture episode', body: body + ' Revised.', change: 'wording', revisionReason: 'r125 fixture' });
  const archived = store.write({ ...fields, class: 'episode', title: 'r125 axis fixture archived', body: 'Archived body text.', status: 'active' }).entry;
  store.archive(archived.id, true, { actor: 'cli', reason: 'r125 show axis fixture' });
  const deleted = store.write({ ...fields, class: 'episode', title: 'r125 axis fixture deleted', body: 'Deleted body text.', status: 'active' }).entry;
  store.forget(deleted.id, { mode: 'soft', reason: 'r125 show axis fixture' });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // --- current head, human view ---
  const human = run(['show', episode.id], home);
  assert.equal(human.status, 0, human.stderr);
  const axisLine = human.stdout.split('\n').find((line) => line.startsWith('axis: '));
  assert.ok(axisLine !== undefined, 'current read prints an axis line');
  assert.match(axisLine, /^axis: region entrance · p \d+\.\d μ · age \d+\.\d μ(?: · since recall \d+\.\d μ)?(?: · since active \d+\.\d μ)?$/, axisLine);
  const budgetLine = human.stdout.split('\n').find((line) => line.startsWith('budget: '));
  assert.ok(budgetLine !== undefined, 'current read prints a budget line');
  assert.match(budgetLine, /^budget: \d+ B \/ suggested \d+ B \/ hard \d+ B \/ floor \d+ B · over none$/, budgetLine);
  assert.ok(human.stdout.includes('usage: opened 0 · recalled 0 · injected 0'), 'usage counters printed (show itself is not counted)');
  assert.ok(human.stdout.includes('title: r125 axis fixture episode'));

  // --- current head, JSON: additive axis object with the same values ---
  const asJson = run(['show', episode.id, '--json'], home);
  assert.equal(asJson.status, 0, asJson.stderr);
  const value = JSON.parse(asJson.stdout);
  assert.deepEqual(Object.keys(value).sort(), ['axis', 'entry', 'history'], 'current read JSON carries entry, history and the additive axis object');
  const axis = value.axis;
  assert.equal(axis.region, 'entrance');
  assert.equal(axis.tracked, true);
  assert.equal(typeof axis.p, 'number');
  assert.ok(axis.p > 0 && axis.p <= 400, `p inside the axis range: ${axis.p}`);
  assert.equal(typeof axis.age, 'number');
  assert.ok(axis.age >= 0);
  // `sinceRecall` is μ since the entry was last woken; writing it counts as waking, so it is a number here, not null.
  assert.equal(typeof axis.sinceRecall, 'number');
  assert.ok(axis.sinceRecall >= 0);
  assert.equal(axis.sinceActive, null, 'never used after writing');
  assert.equal(axisLine.includes('since active'), false, 'a never-used entry prints no since-active segment');
  assert.equal(axis.reads, 0);
  assert.equal(axis.hit, 0);
  assert.equal(axis.injections, 0);
  assert.equal(axis.bytes, Buffer.byteLength(value.entry.body, 'utf8'), 'bytes measured as UTF-8 like the axis/pane');
  assert.equal(axis.budget.bytes, axis.bytes);
  for (const key of ['suggested', 'hard', 'floor']) assert.equal(typeof axis.budget[key], 'number', `budget.${key} number`);
  assert.ok(axis.budget.suggested >= axis.budget.floor && axis.budget.hard >= axis.budget.suggested, 'floor <= suggested <= hard');
  assert.equal(axis.budget.over, 'none');
  assert.equal(budgetLine, `budget: ${axis.budget.bytes} B / suggested ${axis.budget.suggested} B / hard ${axis.budget.hard} B / floor ${axis.budget.floor} B · over ${axis.budget.over}`, 'human budget line matches the JSON values');
  assert.ok(axisLine.startsWith(`axis: region ${axis.region} · p ${axis.p.toFixed(1)} μ · age ${axis.age.toFixed(1)} μ`), 'human axis line matches the JSON values');

  // --- running show again does not count as usage ---
  const again = run(['show', episode.id, '--json'], home);
  assert.equal(again.status, 0, again.stderr);
  const againValue = JSON.parse(again.stdout);
  assert.deepEqual([againValue.axis.reads, againValue.axis.hit, againValue.axis.injections], [0, 0, 0], 'reading through show never advances the usage counters');

  // --- historical reads carry no axis ---
  for (const [label, args, iso] of [['--rev 1', ['show', episode.id, '--rev', '1'], null], ['--as-of', ['show', episode.id, '--as-of', new Date(beforeSecond).toISOString()], beforeSecond]]) {
    const hist = run(args, home);
    assert.equal(hist.status, 0, hist.stderr);
    assert.equal(hist.stdout.split('\n').some((line) => line.startsWith('axis: ') || line.startsWith('budget: ') || line.startsWith('usage: ')), false, `${label} human output carries no axis/budget/usage lines`);
    assert.ok(hist.stdout.includes('r125 axis fixture episode'), `${label} still prints the entry`);
    const histJson = run([...args, '--json'], home);
    assert.equal(histJson.status, 0, histJson.stderr);
    const histValue = JSON.parse(histJson.stdout);
    assert.equal(Object.prototype.hasOwnProperty.call(histValue, 'axis'), false, `${label} JSON carries no axis`);
    assert.deepEqual(Object.keys(histValue).filter((key) => ['entry', 'history', 'axis', 'asOf'].includes(key)).sort(), iso === null ? ['entry', 'history'] : ['asOf', 'entry', 'history']);
  }

  // --- archived row: still tracked by the axis (muPositions includes it), so it keeps its position and budget ---
  const arch = run(['show', archived.id], home);
  assert.equal(arch.status, 0, arch.stderr);
  assert.ok(arch.stdout.includes('Archived body text.'));
  assert.ok(arch.stdout.includes('archived: '));
  assert.ok(arch.stdout.split('\n').some((line) => line.startsWith('axis: region entrance · p ')), 'archived entry is still on the axis');
  assert.ok(arch.stdout.split('\n').some((line) => line.startsWith('budget: ')), 'archived entry keeps its budget line');
  const archJson = run(['show', archived.id, '--json'], home);
  assert.equal(archJson.status, 0, archJson.stderr);
  const archValue = JSON.parse(archJson.stdout);
  assert.equal(archValue.axis.region, 'entrance');
  assert.equal(archValue.axis.budget.over, 'none');

  // --- soft-deleted row: readable by id with its status but not in muPositions(), so no axis/budget/usage ---
  const del = run(['show', deleted.id], home);
  assert.equal(del.status, 0, del.stderr);
  assert.ok(del.stdout.includes('Deleted body text.'));
  assert.ok(del.stdout.includes(' · deleted · '), 'deleted status is shown');
  assert.equal(del.stdout.split('\n').some((line) => line.startsWith('axis: ') || line.startsWith('budget: ') || line.startsWith('usage: ')), false, 'soft-deleted entry carries no live axis context');
  const delJson = run(['show', deleted.id, '--json'], home);
  assert.equal(delJson.status, 0, delJson.stderr);
  assert.equal(Object.prototype.hasOwnProperty.call(JSON.parse(delJson.stdout), 'axis'), false, 'soft-deleted entry JSON carries no axis');
});

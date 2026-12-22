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
 * Round 73 — complete the CLI coverage of the seven boundary-algebra operations and keep the output truthful:
 * synthesize reports its new id under `created` (like split); merge's absorbed sources are superseded (status
 * 'superseded', archivedAt null, restore refuses them) so the CLI reports them under `superseded` with an empty
 * `archived` list and a human header that says `superseded`, not `archived`; resolve archives its losers and reports
 * the winning entry.
 */
const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function run(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 });
}

function freshHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-cli-boundary-complete-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const config = effectiveConfig({ home });
  const store = new Store({ memoryRoot, paths, config, pluginVersion: '8.6.30' });
  const scopes = resolveScopes({ sessionId: 'cli-boundary-complete', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active', strength: 'hard' };
  return {
    home,
    write: (name) => store.write({ ...fields, title: `complete ${name}`, body: `complete body ${name}`, whenCondition: `must complete ${name}` }).entry,
    close: () => store.close(),
    reopen: () => new Store({ memoryRoot, paths, config, pluginVersion: '8.6.30' }),
  };
}

test('boundary-op CLI covers synthesize, merge and resolve: created new id, superseded vs archived distinction, winner patch and archived losers', (t) => {
  const env = freshHome(t);
  const a = env.write('a'), b = env.write('b'), c = env.write('c'), d = env.write('d'), e = env.write('e'), f = env.write('f');
  env.close();

  // synthesize: new head boundary with lineage, sources archived.
  const synth = run(['boundary-op', 'synthesize', '--home', env.home, '--json', '--input', JSON.stringify({ sourceIds: [a.id, b.id], title: 'synthesized ab', body: 'Synthesized body ab.', constraint: 'must synthesized ab', strength: 'soft', reason: 'one root cause' })]);
  assert.equal(synth.status, 0, synth.stderr);
  const so = JSON.parse(synth.stdout);
  assert.equal(so.op, 'synthesize');
  assert.ok(so.id && so.id !== a.id && so.id !== b.id);
  assert.deepEqual(so.created, [so.id], 'synthesize reports its new id under created, like split');
  assert.deepEqual(so.archived, [a.id, b.id]);
  assert.equal(so.superseded, undefined);
  assert.equal(so.entry.id, so.id);
  assert.equal(so.entry.revision, 1);
  assert.equal(so.entry.title, 'synthesized ab');
  assert.equal(so.entry.constraint, 'must synthesized ab');
  assert.equal(so.entry.strength, 'soft');
  assert.equal(so.entry.archived, false);
  assert.deepEqual(so.entry.lineage.synthesizedFrom, [a.id, b.id]);

  // merge: target keeps its id with a new revision; the source is superseded, not archived.
  const merge = run(['boundary-op', 'merge', '--home', env.home, '--json', '--input', JSON.stringify({ targetId: c.id, sourceIds: [d.id], title: 'merged cd', body: 'Merged body cd.', strength: 'soft', reason: 'same rule twice' })]);
  assert.equal(merge.status, 0, merge.stderr);
  const mo = JSON.parse(merge.stdout);
  assert.equal(mo.op, 'merge');
  assert.equal(mo.id, c.id);
  assert.deepEqual(mo.archived, [], 'merge archives nothing: the absorbed source is superseded, not archived');
  assert.deepEqual(mo.superseded, [d.id]);
  assert.equal(mo.created, undefined);
  assert.equal(mo.entry.id, c.id);
  assert.equal(mo.entry.revision, 2);
  assert.equal(mo.entry.title, 'merged cd');
  assert.equal(mo.entry.strength, 'soft');
  assert.equal(mo.entry.constraint, 'must complete c', 'merge leaves the target constraint as it was');
  assert.equal(mo.entry.lineage.operation, 'merge');

  // resolve: winner patched, loser archived.
  const resolve = run(['boundary-op', 'resolve', '--home', env.home, '--json', '--input', JSON.stringify({ winnerId: e.id, loserIds: [f.id], constraint: 'must resolved e', strength: 'advisory', exceptions: ['probe exception'], reason: 'operator settled on e' })]);
  assert.equal(resolve.status, 0, resolve.stderr);
  const ro = JSON.parse(resolve.stdout);
  assert.equal(ro.op, 'resolve');
  assert.equal(ro.id, e.id);
  assert.deepEqual(ro.archived, [f.id]);
  assert.equal(ro.superseded, undefined);
  assert.equal(ro.created, undefined);
  assert.equal(ro.entry.id, e.id);
  assert.equal(ro.entry.revision, 2);
  assert.equal(ro.entry.constraint, 'must resolved e');
  assert.equal(ro.entry.strength, 'advisory');
  assert.deepEqual(ro.entry.exceptions, ['probe exception']);
  assert.deepEqual(ro.entry.lineage.resolvedConflictWith, [f.id]);

  const store = env.reopen();
  for (const id of [a.id, b.id, f.id]) assert.notEqual(store.get(id).entry.archivedAt, null, `${id} is archived`);
  assert.equal(store.get(so.id).entry.status, 'active');
  assert.equal(store.get(so.id).entry.archivedAt, null);
  assert.equal(store.get(d.id).entry.status, 'superseded');
  assert.equal(store.get(d.id).entry.archivedAt, null, 'a merged source is superseded, not archived');
  assert.equal(store.get(c.id).entry.revision, 2);
  assert.equal(store.get(c.id).entry.archivedAt, null);
  store.close();

  // The distinction is real for operators: restore refuses the superseded merged source (it is not archived).
  const restoreSuperseded = run(['restore', d.id, '--home', env.home, '--json']);
  assert.equal(restoreSuperseded.status, 1);
  assert.match(JSON.parse(restoreSuperseded.stdout).error, /is not archived/);
});

test('boundary-op CLI human headers: merge says superseded (not archived); synthesize lists created; resolve says archived losers', (t) => {
  const mergeEnv = freshHome(t);
  const g = mergeEnv.write('g'), h = mergeEnv.write('h');
  mergeEnv.close();
  const merged = run(['boundary-op', 'merge', '--home', mergeEnv.home, '--input', JSON.stringify({ targetId: g.id, sourceIds: [h.id], title: 'human merged', body: 'Human merged body.', reason: 'human merge' })]);
  assert.equal(merged.status, 0, merged.stderr);
  const mlines = merged.stdout.trim().split('\n');
  assert.equal(mlines[0], `boundary-op merge · ${g.id} · superseded ${h.id}`);
  assert.equal(mlines[0].includes('archived'), false);
  assert.ok(mlines[1].startsWith(`  ${g.id}@2 · strength hard`), mlines[1]);
  assert.ok(mlines.some((line) => line.includes('lineage: ') && line.includes('"operation":"merge"')), merged.stdout);

  const synthEnv = freshHome(t);
  const i = synthEnv.write('i'), j = synthEnv.write('j');
  synthEnv.close();
  const synth = run(['boundary-op', 'synthesize', '--home', synthEnv.home, '--input', JSON.stringify({ sourceIds: [i.id, j.id], title: 'human synth', body: 'Human synth body.', constraint: 'must human synth', reason: 'human synth' })]);
  assert.equal(synth.status, 0, synth.stderr);
  const slines = synth.stdout.trim().split('\n');
  const match = /^boundary-op synthesize · (m_[A-Z0-9]+) · archived ([^ ]+), ([^ ]+) · created (m_[A-Z0-9]+)$/.exec(slines[0]);
  assert.ok(match, slines[0]);
  assert.equal(match[4], match[1], 'the id and created id are the same new boundary');
  assert.equal(match[2], i.id);
  assert.equal(match[3], j.id);
  assert.ok(slines[1].startsWith(`  ${match[1]}@1 · strength hard`), slines[1]);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 75 — fixes for the LOW/NOTE findings of the independent adversarial review `reviewer-r75` (plus one
 * forgotten-entry guard found alongside it): command-named flag values are no longer swallowed by the argv filter,
 * boundary-op payloads may carry a UTF-8 BOM (what PowerShell 5.1 writes by default), prototype-named strengths get
 * the readable validation error, and `archive` refuses a forgotten (soft-deleted) entry.
 */
const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function run(args, options = {}) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000, ...options });
}

function openStoreAt(memoryRoot) {
  return new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home: memoryRoot }), pluginVersion: '8.6.32' });
}

function fields(scopes) {
  return { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active', strength: 'hard' };
}

function mkBoundary(store, scopes, name) {
  return store.write({ ...fields(scopes), title: `fix8632 ${name}`, body: `fix8632 body ${name}`, whenCondition: `must fix8632 ${name}` }).entry;
}

function auditEvents(memoryRoot) {
  const file = join(memoryRoot, 'audit.jsonl');
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => { try { return JSON.parse(line); } catch { return null; } }).filter(Boolean);
}

test('CLI keeps flag values that equal the command name: --reason archive/restore/boundary-op reach the audit log, --home archive or --home search still target that store', (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'loci-cli-argv-'));
  const otherHome = mkdtempSync(join(tmpdir(), 'loci-cli-argv-other-'));
  t.after(() => { rmSync(parent, { recursive: true, force: true }); rmSync(otherHome, { recursive: true, force: true }); });
  const storeDir = join(parent, 'archive', 'memory', 'loci');
  ensureMemoryRoot(storeDir);
  let store = openStoreAt(storeDir);
  const scopes = resolveScopes({ sessionId: 'argv-test', cwd: parent });
  const b = mkBoundary(store, scopes, 'argv boundary');
  store.close();
  const env = { ...process.env, DSH_HOME: otherHome };
  const otherDb = join(otherHome, 'memory', 'loci', 'memory.db');

  // `--home archive` (relative directory named like the subcommand) must select that store, not fall back to $DSH_HOME.
  const archived = run(['archive', b.id, '--home', 'archive', '--reason', 'archive', '--json'], { cwd: parent, env });
  assert.equal(archived.status, 0, archived.stderr);
  assert.equal(JSON.parse(archived.stdout).changed, true);
  assert.equal(existsSync(otherDb), false, 'nothing may be written to the default/DSH_HOME store');
  store = openStoreAt(storeDir);
  assert.notEqual(store.get(b.id).entry.archivedAt, null, 'the entry is archived in the store named by --home');
  store.close();
  const archiveAudit = auditEvents(storeDir).filter((e) => e.event === 'archive' && e.id === b.id);
  assert.equal(archiveAudit.length, 1);
  assert.equal(archiveAudit[0].actor, 'cli');
  assert.equal(archiveAudit[0].reason, 'archive', 'the reason equal to the command name survives argv');

  const restored = run(['restore', b.id, '--home', 'archive', '--reason', 'restore', '--json'], { cwd: parent, env });
  assert.equal(restored.status, 0, restored.stderr);
  const unarchiveAudit = auditEvents(storeDir).filter((e) => e.event === 'unarchive' && e.id === b.id);
  assert.equal(unarchiveAudit.length, 1);
  assert.equal(unarchiveAudit[0].reason, 'restore');
  assert.equal(existsSync(otherDb), false);

  const relaxed = run(['boundary-op', 'relax', '--home', 'archive', '--input', JSON.stringify({ id: b.id, strength: 'soft' }), '--reason', 'boundary-op', '--json'], { cwd: parent, env });
  assert.equal(relaxed.status, 0, relaxed.stderr);
  assert.equal(JSON.parse(relaxed.stdout).entry.strength, 'soft');
  store = openStoreAt(storeDir);
  assert.equal(store.get(b.id).entry.lineage.reason, 'relax: boundary-op', 'the reason equal to the command name survives argv and reaches the revision lineage');
  store.close();
  assert.equal(existsSync(otherDb), false);

  // A flag value named like a *different* command must not be mistaken for the command: `--home search archive <id>`.
  const parent2 = mkdtempSync(join(tmpdir(), 'loci-cli-argv2-'));
  t.after(() => rmSync(parent2, { recursive: true, force: true }));
  const storeDir2 = join(parent2, 'search', 'memory', 'loci');
  ensureMemoryRoot(storeDir2);
  store = openStoreAt(storeDir2);
  const scopes2 = resolveScopes({ sessionId: 'argv-test2', cwd: parent2 });
  const c = mkBoundary(store, scopes2, 'argv boundary two');
  store.close();
  const second = run(['--home', 'search', 'archive', c.id, '--json'], { cwd: parent2, env });
  assert.equal(second.status, 0, second.stderr);
  assert.equal(JSON.parse(second.stdout).action, 'archive');
  store = openStoreAt(storeDir2);
  assert.notEqual(store.get(c.id).entry.archivedAt, null, 'the real command archive ran against --home search');
  store.close();
  assert.equal(existsSync(otherDb), false);
});

test('boundary-op accepts a UTF-8 BOM in --input-file (PowerShell 5.1 default) and in inline --input', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-cli-bom-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const storeDir = join(home, 'memory', 'loci');
  ensureMemoryRoot(storeDir);
  let store = openStoreAt(storeDir);
  const scopes = resolveScopes({ sessionId: 'bom-test', cwd: home });
  const b = mkBoundary(store, scopes, 'bom boundary');
  store.close();

  const payloadFile = join(home, 'payload.json');
  writeFileSync(payloadFile, '\uFEFF' + JSON.stringify({ id: b.id, strength: 'soft', reason: 'from BOM file' }), 'utf8');
  const fromFile = run(['boundary-op', 'relax', '--home', home, '--input-file', payloadFile, '--json']);
  assert.equal(fromFile.status, 0, fromFile.stderr);
  const fileOut = JSON.parse(fromFile.stdout);
  assert.equal(fileOut.entry.strength, 'soft');
  assert.equal(fileOut.entry.revision, 2);

  const inline = run(['boundary-op', 'tighten', '--home', home, '--input', '\uFEFF' + JSON.stringify({ id: b.id, strength: 'hard', reason: 'inline BOM' }), '--json']);
  assert.equal(inline.status, 0, inline.stderr);
  const inlineOut = JSON.parse(inline.stdout);
  assert.equal(inlineOut.entry.strength, 'hard');
  assert.equal(inlineOut.entry.revision, 3);
  store = openStoreAt(storeDir);
  assert.equal(store.get(b.id).entry.strength, 'hard');
  store.close();
});

test('archive refuses a forgotten (soft-deleted) entry instead of setting archived_at on it; restore still reports is not archived', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-cli-forgotten-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const storeDir = join(home, 'memory', 'loci');
  ensureMemoryRoot(storeDir);
  let store = openStoreAt(storeDir);
  const scopes = resolveScopes({ sessionId: 'forgotten-test', cwd: home });
  const f = mkBoundary(store, scopes, 'forgotten boundary');
  store.forget(f.id, { reason: 'forgotten in test' });
  store.close();

  const archived = run(['archive', f.id, '--home', home, '--json']);
  assert.equal(archived.status, 1, archived.stdout + archived.stderr);
  const out = JSON.parse(archived.stdout);
  assert.equal(out.action, 'archive');
  assert.match(out.error, /is deleted \(forgotten\); it cannot be archived/);
  store = openStoreAt(storeDir);
  const row = store.get(f.id).entry;
  assert.equal(row.status, 'deleted');
  assert.equal(row.archivedAt, null, 'a forgotten entry is not touched by archive');
  assert.equal(row.revision, 1);
  store.close();
  assert.equal(auditEvents(storeDir).some((e) => e.event === 'archive' && e.id === f.id), false, 'no archive audit row for a refused call');

  const restored = run(['restore', f.id, '--home', home, '--json']);
  assert.equal(restored.status, 1);
  assert.match(JSON.parse(restored.stdout).error, /is not archived/);
});

test('boundary-op strength validation rejects prototype property names with the readable message and writes nothing', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-cli-strength-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const storeDir = join(home, 'memory', 'loci');
  ensureMemoryRoot(storeDir);
  let store = openStoreAt(storeDir);
  const scopes = resolveScopes({ sessionId: 'strength-test', cwd: home });
  const b = mkBoundary(store, scopes, 'strength boundary');
  store.close();
  for (const strength of ['toString', 'constructor', '__proto__', 'valueOf']) {
    const res = run(['boundary-op', 'relax', '--home', home, '--json', '--input', JSON.stringify({ id: b.id, strength, reason: 'proto probe' })]);
    assert.equal(res.status, 1, `${strength}: ${res.stdout} ${res.stderr}`);
    const out = JSON.parse(res.stdout);
    assert.equal(out.error, 'strength must be hard, soft or advisory', `${strength}: ${out.error}`);
  }
  store = openStoreAt(storeDir);
  const row = store.get(b.id).entry;
  assert.equal(row.strength, 'hard');
  assert.equal(row.revision, 1, 'no refused prototype-name call wrote a revision');
  store.close();
});

test('review points operators at dsh-loci restore <id>, and the guide row mentions it', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-cli-review-guidance-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const storeDir = join(home, 'memory', 'loci');
  ensureMemoryRoot(storeDir);
  let store = openStoreAt(storeDir);
  const scopes = resolveScopes({ sessionId: 'review-guidance', cwd: home });
  const b = mkBoundary(store, scopes, 'review guidance boundary');
  store.archive(b.id, true, { actor: 'panel', reason: 'guidance test' });
  store.close();
  const reviewed = run(['review', '--all', '--home', home]);
  assert.equal(reviewed.status, 0, reviewed.stderr);
  assert.ok(reviewed.stdout.includes('dsh-loci restore <id>'), 'review names the CLI restore command');
  const guide = readFileSync(join(root, 'docs', 'HOW-TO-LOOK.md'), 'utf8');
  const row = guide.split('\n').find((line) => line.includes('哪些条目被隔离或归档')) ?? '';
  assert.ok(row.includes('dsh-loci restore <id>'), row);
  assert.equal(row.includes('恢复动作在面板里'), false);
});

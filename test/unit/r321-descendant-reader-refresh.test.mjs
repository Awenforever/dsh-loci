import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createDescendantReader } from '../../src/host/session-meta.js';
import { resolveScopes, readScopeKeys } from '../../src/host/scope.js';

/**
 * Round 321 (8.6.266) — the session-descendant reader used to scan the sessions directory once and freeze the result
 * behind a `scanned` flag. A sub-agent session created after the first call was therefore never a descendant (the
 * parent's read set kept missing its `session:<child>` key) until the Host restarted.
 *
 * Observed before the fix (temporary probe, real zstdCompressSync logs and the real reader + scope resolver):
 * beforeChild [] -> afterChild [] even though a fresh createDescendantReader saw ['child-321']; the parent's read set
 * held only session:parent-321, and a grandchild added later was invisible too.
 *
 * Fix (comment notes 8.6.266 / round 321; src/host/session-meta.js): every call re-lists the two directory levels and
 * rebuilds the child map; only a session directory not seen before pays a header read (the header frame is immutable),
 * and a removed directory drops out of the map.
 */
const writeSession = (sessions, bare, header) => {
  const dir = join(sessions, '--ws--', `session-${bare}`);
  mkdirSync(dir, { recursive: true });
  const line = `${JSON.stringify({ type: 'session', id: `session-${bare}`, ...header })}\n`;
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(line, 'utf8')));
};

test('r321: a sub-agent session spawned after the first scan becomes a descendant, and in the parent read set', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r321-desc-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  writeSession(sessions, 'parent-321', { parentSession: null, origin: 'user', delegationDepth: 0 });
  const descendants = createDescendantReader(sessions);
  // The reader is created once at plugin activation; its first call happens before any sub-agent exists.
  assert.deepEqual(descendants('parent-321'), [], 'no child yet');
  assert.deepEqual(descendants('parent-321'), [], 'a second call is still empty');
  writeSession(sessions, 'child-321', { parentSession: 'session-parent-321', origin: 'subagent', delegationDepth: 1 });
  assert.deepEqual(descendants('parent-321'), ['child-321'], 'the child that appeared after the first scan is seen');
  assert.deepEqual(descendants('parent-321'), ['child-321'], 'repeated calls do not duplicate the child');
  assert.deepEqual(descendants('session-parent-321'), ['child-321'], 'the session- prefix is still stripped');
  // The consequence the defect had: the parent's readable session scopes.
  const scopes = resolveScopes({ sessionId: 'parent-321', cwd: 'C:/work/r321', sessionIds: descendants('parent-321') });
  assert.ok(readScopeKeys(scopes).includes('session:child-321'), 'the parent read set includes the spawned session key');
});

test('r321: the refreshed tree follows grandchildren, ignores an unreadable directory, and drops a removed session', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r321-tree-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  writeSession(sessions, 'parent-321', { parentSession: null, origin: 'user', delegationDepth: 0 });
  const descendants = createDescendantReader(sessions);
  assert.deepEqual(descendants('parent-321'), [], 'no child yet');
  writeSession(sessions, 'child-321', { parentSession: 'session-parent-321', origin: 'subagent', delegationDepth: 1 });
  assert.deepEqual(descendants('parent-321'), ['child-321'], 'child appears immediately');
  writeSession(sessions, 'grandchild-321', { parentSession: 'session-child-321', origin: 'subagent', delegationDepth: 2 });
  assert.deepEqual(descendants('parent-321'), ['child-321', 'grandchild-321'], 'grandchild is reached breadth first');
  // A directory whose log is not a zstd frame is not a child and must not break the scan.
  const junk = join(sessions, '--ws--', 'session-junk-321');
  mkdirSync(junk, { recursive: true });
  writeFileSync(join(junk, 'session.v4.jsonl.zstd'), 'not a zstd frame');
  assert.deepEqual(descendants('parent-321'), ['child-321', 'grandchild-321'], 'unreadable directory is ignored');
  // Removing the child removes the link; a reader built from scratch agrees.
  rmSync(join(sessions, '--ws--', 'session-child-321'), { recursive: true, force: true });
  assert.deepEqual(descendants('parent-321'), [], 'removed child drops out');
  assert.deepEqual(descendants('parent-321'), createDescendantReader(sessions)('parent-321'), 'a fresh reader sees the same tree');
});

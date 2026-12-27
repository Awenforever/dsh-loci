import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, realpathSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { selectScope } from '../../src/host/scope.js';
import { exportMarkdown } from '../../src/host/store/export.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 211 (8.6.162) — exportMarkdown preflights its two output ROOTS against paths.root before any write.
 *
 * Observed on the 8.6.161 source (probe-export-rootlink-r211.mjs; throwaway mkdtemp home, real Store + layout, outside
 * dirs are separate mkdtemp dirs each holding a user sentinel file; junction removed explicitly, stores closed before
 * cleanup; exit 0, stderr 0 bytes, cleanup removed, leftovers 0):
 *   A  paths.exports replaced by a junction to an outside dir, markdown root real → exportMarkdown RETURNED NORMALLY
 *      with { files: 1, bytes: 374, staleRemoved: 0 }; the outside dir then held `memory-<ms>.md` (80 bytes) next to its
 *      sentinel, i.e. the summary was written outside paths.root through the junction.
 *   B  paths.markdown replaced by a junction to an outside dir, exports root real → threw, but only inside the nested
 *      assertInside: `refusing path outside <outsideB>: <home>\memory\loci\markdown\workspace` (the outside target named
 *      as the root); the outside dir kept only its sentinel and exports stayed empty.
 *   C  control healthy export → files 1, bytes 374, staleRemoved 0; markdown has the one document, exports the summary.
 * Fix (src/host/store/export.js exportMarkdown): after the two not-a-directory guards, when paths.root exists call
 * assertInside(paths.root, paths.markdown) and assertInside(paths.root, paths.exports) before planning or any write.
 * A root resolving outside paths.root is refused up front with `refusing path outside <root>: <rootPath> resolves to
 * <outside>`; links resolving inside paths.root remain allowed; missing paths.root skips the check (nothing below it can
 * exist yet — avoids the 8.6.160/8.6.161 false refusal of deepestExisting above a missing root).
 */
const WIN = process.platform === 'win32';
function seedOne(t) {
  const env = openTestStore(t, {}, { now: () => 1798400000000 });
  const { scope, key, label } = selectScope(env.scopes, 'workspace');
  env.store.write({ scope, scopeKey: key, scopeLabel: label, class: 'episode', trustSource: 'user', title: 'workspace entry r211', body: 'Body r211.' });
  return env;
}
function filesUnder(root) {
  const out = [];
  const walk = (dir) => {
    let entries = [];
    try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full); else out.push(full.slice(root.length + 1).split(sep).join('/'));
    }
  };
  walk(root);
  return out.sort();
}
function assertOutsideRefusal(error, rootPath, outsidePath) {
  assert.ok(error instanceof Error, 'an Error is thrown');
  assert.ok(error.message.startsWith('refusing path outside '), `message starts with the refusal: ${error.message}`);
  assert.ok(error.message.includes(`${rootPath} resolves to ${realpathSync(outsidePath)}`), `message names the root and its outside target: ${error.message}`);
}

test('exports root: a junction to an outside dir is refused before any write; the outside dir keeps only its file', (t) => {
  const env = seedOne(t);
  const outside = join(env.home, 'outside-exports');
  mkdirSync(outside);
  writeFileSync(join(outside, 'user-sentinel.md'), 'existing user content', 'utf8');
  rmSync(env.paths.exports, { recursive: true, force: true });
  const link = env.paths.exports;
  try {
    symlinkSync(outside, link, WIN ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${String(error?.code ?? error)}`);
    return;
  }
  try {
    assert.throws(() => exportMarkdown(env.store, env.paths), (error) => {
      assertOutsideRefusal(error, link, outside);
      return true;
    });
    assert.deepEqual(filesUnder(outside), ['user-sentinel.md'], 'no summary leaked into the outside directory');
    assert.equal(filesUnder(env.paths.markdown).length, 0, 'no entry markdown was written either');
    assert.equal(existsSync(join(env.paths.markdown, 'workspace')), false);
  } finally {
    // Remove only the link (never its target) so the recover check below needs no other change.
    if (WIN) rmdirSync(link); else unlinkSync(link);
  }
  const ok = exportMarkdown(env.store, env.paths);
  assert.equal(ok.files, 1);
  assert.equal(filesUnder(outside).length, 1, 'the outside dir still holds only its own file');
  assert.equal(filesUnder(env.paths.exports).filter((f) => f.startsWith('memory-') && f.endsWith('.md')).length, 1);
  assert.equal(filesUnder(env.paths.markdown).filter((f) => f.endsWith('.md')).length, 1);
});

test('markdown root: a junction to an outside dir is refused up front with the paths.root message, before any write', (t) => {
  const env = seedOne(t);
  const outside = join(env.home, 'outside-markdown');
  mkdirSync(outside);
  writeFileSync(join(outside, 'user-sentinel.md'), 'existing user content', 'utf8');
  rmSync(env.paths.markdown, { recursive: true, force: true });
  const link = env.paths.markdown;
  try {
    symlinkSync(outside, link, WIN ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${String(error?.code ?? error)}`);
    return;
  }
  try {
    assert.throws(() => exportMarkdown(env.store, env.paths), (error) => {
      assertOutsideRefusal(error, link, outside);
      assert.equal(error.message.includes(join(link, 'workspace')), false, 'refused as the root itself, not via a nested component');
      return true;
    });
    assert.deepEqual(filesUnder(outside), ['user-sentinel.md'], 'nothing was written outside');
    assert.deepEqual(filesUnder(env.paths.exports), [], 'no summary was written inside either');
  } finally {
    if (WIN) rmdirSync(link); else unlinkSync(link);
  }
  // The markdown root is now absent (fresh-root path from 8.6.161); export recreates it and succeeds.
  const ok = exportMarkdown(env.store, env.paths);
  assert.equal(ok.files, 1);
  assert.equal(filesUnder(outside).length, 1);
  assert.equal(filesUnder(env.paths.markdown).filter((f) => f.endsWith('.md')).length, 1);
  assert.equal(filesUnder(env.paths.exports).filter((f) => f.startsWith('memory-') && f.endsWith('.md')).length, 1);
});

test('control: healthy export of one entry is unchanged', (t) => {
  const env = seedOne(t);
  const result = exportMarkdown(env.store, env.paths);
  assert.equal(result.files, 1);
  assert.ok(result.bytes > 0);
  assert.equal(result.staleRemoved, 0);
  assert.equal(existsSync(result.exportFile), true);
  assert.equal(filesUnder(env.paths.markdown).filter((f) => f.endsWith('.md')).length, 1);
  assert.equal(filesUnder(env.paths.exports).filter((f) => f.startsWith('memory-') && f.endsWith('.md')).length, 1);
});

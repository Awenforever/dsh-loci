import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { MAX_ROOT_DEPTH, canonicalDir, findProjectRootInfo, pathDepth } from '../../src/host/scope.js';

/**
 * The project-root walk must not lie when it gives up.
 *
 * Before `truncated` existed, a directory deeper than the cap looked exactly like a
 * directory outside any repository: `found: false`, `project` silently equal to
 * `workspace`, entries no longer shared across the project, and nothing anywhere said
 * why. The walk still stops at the cap — that is a deliberate cost decision — but it
 * now says it stopped.
 */

/** Make a directory chain `depth` levels under a fresh temp root. */
function chain(t, depth) {
  const root = mkdtempSync(join(tmpdir(), 'loci-depth-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let current = root;
  for (let level = 0; level < depth; level += 1) {
    current = join(current, `d${level}`);
    mkdirSync(current);
  }
  return { root, leaf: current };
}

test('a repository at the leaf is found without reporting truncation', (t) => {
  const { leaf } = chain(t, 2);
  mkdirSync(join(leaf, '.git'));
  const info = findProjectRootInfo(leaf);
  assert.equal(info.found, true);
  assert.equal(info.truncated, false);
  // Compare against the canonical leaf, not the spelling `tmpdir()` returned: on a Windows runner `tmpdir()`
  // may use the 8.3 short name (`RUNNER~1`) while `realpathSync.native` resolves it to the long one (`runneradmin`).
  // Canonicalization is the contract; the spelling is not.
  assert.equal(info.root, canonicalDir(leaf));
});

test('a repository above the cap is reported as truncated, not as absent', (t) => {
  const { root, leaf } = chain(t, MAX_ROOT_DEPTH + 4);
  mkdirSync(join(root, '.git'));
  const info = findProjectRootInfo(leaf);
  assert.equal(info.found, false);
  assert.equal(info.truncated, true, 'the walk stopped early and must say so');
  assert.equal(info.root, canonicalDir(leaf));
});

test('a directory with no repository anywhere stops at the filesystem root without claiming truncation', () => {
  // The temp dir itself is not inside a repository on CI hosts; if someone runs this in
  // one, the walk finds it and the assertion is still true (truncated stays false).
  const info = findProjectRootInfo(tmpdir());
  assert.equal(info.truncated, false);
});

test('pathDepth counts levels so doctor can say how far up the root was', () => {
  assert.equal(pathDepth('/a/b/c'), 3);
  // A Windows drive letter is one more segment: C:\Users\king_\repo is four below the root.
  assert.equal(pathDepth('C:\\Users\\king_\\repo'), 4);
  assert.equal(pathDepth(''), 0);
});

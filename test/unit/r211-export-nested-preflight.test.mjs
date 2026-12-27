import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readdirSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { test } from 'node:test';
import { selectScope } from '../../src/host/scope.js';
import { exportMarkdown } from '../../src/host/store/export.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 210 (8.6.160) — exportMarkdown preflights every entry's nested target directory before the first write.
 *
 * Observed on the 8.6.159 source (probe-export-preflight-r210.mjs, throwaway mkdtemp homes/outside dir, repo Store,
 * stores closed before cleanup, exit 0, stderr 0 bytes, cleanup removed, no leftovers), with a workspace entry written
 * before a project entry:
 *   A  a regular file at markdown/project: exportMarkdown wrote workspace/episode/<id>.md (workspaceEntryWritten true)
 *      and then threw `ENOTDIR: not a directory, mkdir '<markdown>\project\episode'`; exports dir was still empty.
 *   B  a junction at markdown/project pointing to an outside dir: it wrote workspace/episode/<id>.md and then threw
 *      `refusing path outside <markdown>: <markdown>\project\episode resolves to <outside>`; the outside dir stayed empty.
 *   C  control healthy export of the same two entries → files 2, bytes 731.
 * Fix (src/host/store/export.js exportMarkdown): plan all documents first — get/skip decisions, then for each entry
 * walk safeName(scope) and safeName(class) from paths.markdown: assertInside(paths.markdown, component) (refuses a link
 * resolving outside the root) and, when a component exists, require statSync(component).isDirectory() or throw
 * `not a directory: <component>`; toMarkdown is computed in the planning loop. Only then mkdir+write each planned file.
 * A preflight failure leaves the markdown tree and exports dir untouched; a healthy export is unchanged.
 * 8.6.161 follow-up: the first 8.6.160 build ran assertInside(paths.markdown, component) even when paths.markdown did
 * not exist yet; on a fresh root the realpath check then resolved the deepest existing prefix to the PARENT of the
 * missing root and refused a healthy first export (caught by the extracted-registry probe-reg8760 healthy control).
 * exportMarkdown now validates components only when the markdown root already exists; the fresh-root case is test 4.
 */
const WIN = process.platform === 'win32';
function fields(scopes, kind) {
  const { scope, key, label } = selectScope(scopes, kind);
  return { scope, scopeKey: key, scopeLabel: label };
}
function seedTwo(t) {
  const env = openTestStore(t, {}, { now: () => 1798400000000 });
  env.store.write({ ...fields(env.scopes, 'workspace'), class: 'episode', trustSource: 'user', title: 'workspace entry', body: 'Body of the workspace entry.' });
  env.store.write({ ...fields(env.scopes, 'project'), class: 'episode', trustSource: 'user', title: 'project entry', body: 'Body of the project entry.' });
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

test('a regular file at a nested scope directory fails with not a directory before any entry markdown is written', (t) => {
  const env = seedTwo(t);
  mkdirSync(env.paths.markdown, { recursive: true });
  const blocker = join(env.paths.markdown, 'project');
  writeFileSync(blocker, 'a file occupying the scope directory path', 'utf8');
  assert.throws(() => exportMarkdown(env.store, env.paths), (error) => error instanceof Error && error.message === `not a directory: ${blocker}`);
  assert.deepEqual(filesUnder(env.paths.markdown), ['project'], 'no workspace entry was written before the failure');
  assert.equal(existsSync(join(env.paths.markdown, 'workspace')), false, 'not even the workspace directory was created');
  assert.equal(existsSync(join(env.paths.exports, 'memory-1798400000000.md')), false, 'no summary was written');
  assert.equal(statSync(blocker).isFile(), true);
  // Recover: remove the blocker; the same export now writes both documents and the summary.
  rmSync(blocker, { force: true });
  const ok = exportMarkdown(env.store, env.paths);
  assert.equal(ok.files, 2);
  const files = filesUnder(env.paths.markdown);
  assert.equal(files.filter((f) => f.endsWith('.md')).length, 2);
  assert.equal(existsSync(ok.exportFile), true);
});

test('a junction at a nested scope directory pointing outside is refused before any entry markdown is written', (t) => {
  const env = seedTwo(t);
  mkdirSync(env.paths.markdown, { recursive: true });
  const outside = join(env.home, 'outside-docs');
  mkdirSync(outside);
  const link = join(env.paths.markdown, 'project');
  try {
    symlinkSync(outside, link, WIN ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${String(error?.code ?? error)}`);
    return;
  }
  try {
    assert.throws(() => exportMarkdown(env.store, env.paths), /refusing path outside .* resolves to /);
    assert.deepEqual(filesUnder(env.paths.markdown), ['project'], 'the workspace entry was not written');
    assert.equal(existsSync(join(env.paths.markdown, 'workspace')), false);
    assert.deepEqual(filesUnder(outside), [], 'nothing was written to the outside directory');
    // The store layout may already contain the exports directory; what matters is that no summary file was created.
    assert.deepEqual(filesUnder(env.paths.exports), [], 'no summary was written');
  } finally {
    // Remove the link itself, never its target: a directory junction is removed with rmdir on Windows, a directory
    // symlink with unlink on POSIX. (rmSync on a junction in this Node build throws ERR_FS_EISDIR without recursive.)
    if (WIN) rmdirSync(link); else unlinkSync(link);
  }
  const ok = exportMarkdown(env.store, env.paths);
  assert.equal(ok.files, 2);
  assert.equal(filesUnder(env.paths.markdown).filter((f) => f.endsWith('.md')).length, 2);
});

test('control: a healthy export of the same two entries is unchanged', (t) => {
  const env = seedTwo(t);
  const result = exportMarkdown(env.store, env.paths);
  assert.equal(result.files, 2);
  assert.ok(result.bytes > 0);
  assert.equal(result.staleRemoved, 0);
  assert.equal(existsSync(result.exportFile), true);
  const files = filesUnder(env.paths.markdown);
  assert.equal(files.filter((f) => f.startsWith('workspace/episode/') && f.endsWith('.md')).length, 1);
  assert.equal(files.filter((f) => f.startsWith('project/episode/') && f.endsWith('.md')).length, 1);
});

test('fresh root: export works when the markdown directory does not exist yet (8.6.161 regression fix)', (t) => {
  const env = seedTwo(t);
  rmSync(env.paths.markdown, { recursive: true, force: true });
  assert.equal(existsSync(env.paths.markdown), false, 'precondition: markdown root absent before the first export');
  const result = exportMarkdown(env.store, env.paths);
  assert.equal(result.files, 2);
  assert.ok(result.bytes > 0);
  assert.equal(existsSync(result.exportFile), true);
  const files = filesUnder(env.paths.markdown);
  assert.equal(files.filter((f) => f.endsWith('.md')).length, 2);
  assert.equal(files.filter((f) => f.startsWith('workspace/episode/')).length, 1);
  assert.equal(files.filter((f) => f.startsWith('project/episode/')).length, 1);
});

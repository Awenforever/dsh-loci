import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportMarkdown, importMarkdown } from '../../src/host/store/export.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 209 (8.6.159) — the Loci projection import walker no longer follows links out of the import root, reports
 * directories it cannot read, and treats .MD as Markdown on case-insensitive filesystems.
 *
 * Observed on the 8.6.158 source (probe-import-walk-r209.mjs, throwaway mkdtemp base under %TEMP%, stores closed before
 * cleanup, exit 0, stderr 0 bytes, cleanup removed, no leftover dirs):
 *   Q1  a directory junction `linked` created inside the target's memory root pointing at `outside/` (outside the root)
 *       was followed by the walker's `statSync`: importMarkdown returned imported 2 and the target held BOTH titles,
 *       "inside root document" and the outside document "outside loan document". readdirSync(withFileTypes) reports
 *       the junction as isSymbolicLink true / isDirectory false — the peer importers and the stale-document pruner
 *       already ignore links; only export.js walkMarkdown used statSync on each child. (A file symlink could not be
 *       created here: EPERM; code-wise statSync followed those too.)
 *   Q2  a subdirectory denied with icacls (readdirSync → EPERM) was swallowed by walkMarkdown's `catch { return; }`:
 *       importMarkdown returned imported 1, skipped 0, errors [] — the hidden document vanished without a word.
 * Fix (src/host/store/export.js walkMarkdown + one loop in importMarkdown): readdirSync(current, { withFileTypes:
 * true }); skip entry.isSymbolicLink(); descend only entry.isDirectory(); list only entry.isFile() with the
 * case-insensitive-for-win32/darwin .md extension test; collect unreadable directories in `problems` (except ENOENT on
 * the root, the ordinary "no export yet" state of the default projection dir) and push them into importMarkdown's errors.
 */
const FIXED = 1798400000000;
const USER = process.env.USERNAME ?? '';
const WIN = process.platform === 'win32';

function seeded(t) {
  const env = openTestStore(t, {}, { now: () => FIXED });
  const fields = workspaceFields(env.scopes);
  env.store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'inside root document', body: 'Body of the inside document.' });
  env.store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'outside loan document', body: 'Body of the outside document.' });
  exportMarkdown(env.store, env.paths);
  const dir = join(env.paths.markdown, 'workspace', 'episode');
  const texts = readdirSync(dir).map((n) => readFileSync(join(dir, n), 'utf8'));
  const docFor = (title) => {
    const doc = texts.find((x) => x.includes(`title: "${title}"`));
    assert.ok(doc, `exported document for ${title}`);
    return doc;
  };
  const countTitle = (needle) => env.store.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE title = ?').get(needle).n;
  return { ...env, fields, docFor, countTitle };
}

test('a directory junction/symlink inside the import root is not followed: the outside document is not imported', (t) => {
  const env = seeded(t);
  const importDir = join(env.paths.root, 'import-src');
  mkdirSync(importDir);
  writeFileSync(join(importDir, 'inside.md'), env.docFor('inside root document'), 'utf8');
  const outsideDir = join(env.home, 'outside-docs');
  mkdirSync(outsideDir);
  const loanFile = join(outsideDir, 'loan.md');
  writeFileSync(loanFile, env.docFor('outside loan document'), 'utf8');
  try {
    symlinkSync(outsideDir, join(importDir, 'linked'), WIN ? 'junction' : 'dir');
  } catch (error) {
    t.skip(`cannot create a directory link here: ${String(error?.code ?? error)}`);
    return;
  }
  let fileLinkCreated = false;
  try {
    symlinkSync(loanFile, join(importDir, 'trap.md'), 'file');
    fileLinkCreated = true;
  } catch {
    /* file symlinks need a privilege on Windows; the junction above is the reachable case */
  }
  // The outside document exists once as the seeded entry; the import must not add another copy.
  assert.equal(env.countTitle('outside loan document'), 1);
  const result = importMarkdown(env.store, env.paths, { dir: importDir });
  assert.deepEqual(result, { imported: 1, skipped: 0, errors: [] });
  assert.equal(env.countTitle('inside root document'), 2, 'the real inside document was imported');
  assert.equal(env.countTitle('outside loan document'), 1, 'nothing from the linked outside directory was imported');
  t.diagnostic(`file symlink created: ${fileLinkCreated}`);
});

test('an unreadable subdirectory is reported in errors; readable siblings still import', (t) => {
  const env = rooted(t);
  const okMd = env.docFor('readable sibling document');
  const importDir = join(env.paths.root, 'import-src2');
  mkdirSync(importDir);
  writeFileSync(join(importDir, 'ok.md'), okMd, 'utf8');
  const blocked = join(importDir, 'blocked');
  mkdirSync(blocked);
  writeFileSync(join(blocked, 'hidden.md'), env.docFor('hidden blocked document'), 'utf8');
  const restore = denyRead(blocked);
  if (restore === undefined) {
    t.skip('cannot make a directory unreadable on this platform');
    return;
  }
  try {
    let readable = true;
    try { readdirSync(blocked); } catch { readable = false; }
    assert.equal(readable, false, 'the test directory is really unreadable before the import');
    const result = importMarkdown(env.store, env.paths, { dir: importDir });
    assert.equal(result.imported, 1);
    assert.equal(result.skipped, 0);
    assert.equal(result.errors.length, 1);
    assert.equal(result.errors[0].file, blocked);
    assert.match(result.errors[0].error, /^cannot read directory: /);
    assert.match(result.errors[0].error, /EPERM|EACCES/);
    assert.equal(env.countTitle('readable sibling document'), 2);
    assert.equal(env.countTitle('hidden blocked document'), 1, 'the file under the unreadable directory was not read');
  } finally {
    restore();
  }
});

test('on case-insensitive filesystems a real .MD file is listed like the generated-document helpers do', (t) => {
  if (!WIN) {
    t.skip('only meaningful where .MD and .md are the same name');
    return;
  }
  const env = seeded(t);
  const importDir = join(env.paths.root, 'import-src3');
  mkdirSync(importDir);
  writeFileSync(join(importDir, 'UPPER.MD'), env.docFor('inside root document'), 'utf8');
  const result = importMarkdown(env.store, env.paths, { dir: importDir });
  assert.deepEqual(result, { imported: 1, skipped: 0, errors: [] });
  assert.equal(env.countTitle('inside root document'), 2);
});

function rooted(t) {
  const env = openTestStore(t, {}, { now: () => FIXED });
  const fields = workspaceFields(env.scopes);
  env.store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'readable sibling document', body: 'Body of the readable sibling.' });
  env.store.write({ ...fields, class: 'episode', trustSource: 'user', title: 'hidden blocked document', body: 'Body of the hidden document.' });
  exportMarkdown(env.store, env.paths);
  const dir = join(env.paths.markdown, 'workspace', 'episode');
  const texts = readdirSync(dir).map((n) => readFileSync(join(dir, n), 'utf8'));
  const docFor = (title) => texts.find((x) => x.includes(`title: "${title}"`));
  const countTitle = (needle) => env.store.db.prepare('SELECT COUNT(*) AS n FROM memory WHERE title = ?').get(needle).n;
  return { ...env, fields, docFor, countTitle };
}

/** Make `dir` unreadable; returns a restore function, or undefined when the OS refused to make it unreadable. */
function denyRead(dir) {
  if (WIN) {
    const deny = spawnSync('icacls', [dir, '/deny', `${USER}:(OI)(CI)(F)`], { encoding: 'utf8' });
    if (deny.status !== 0) return undefined;
    return () => {
      try { spawnSync('icacls', [dir, '/remove:d', USER], { encoding: 'utf8' }); } catch {}
      try { spawnSync('icacls', [dir, '/reset', '/T', '/C', '/Q'], { encoding: 'utf8' }); } catch {}
    };
  }
  try {
    chmodSync(dir, 0o000);
  } catch {
    return undefined;
  }
  return () => { try { chmodSync(dir, 0o755); } catch {} };
}

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { test } from 'node:test';
import { exportMarkdown } from '../../src/host/store/export.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 208 (8.6.158) — export summary files are never overwritten, and a broken exports directory fails before the
 * markdown projection is touched.
 *
 * Observed on the 8.6.157 source (probe-export-summary-r208.mjs, throwaway mkdtemp homes, Date.now pinned for case A,
 * stores closed before cleanup, cleanup removed, exit 0, stderr 0 bytes):
 *   A. Two exports in the same millisecond (one extra entry written between them) both returned
 *      `exports\memory-1798400000000.md`; readdirSync(exports) held only that one file and the surviving summary read
 *      "2 files · 774 bytes" — the first export's summary ("1 files · 386 bytes") was silently lost.
 *   B. With `exports` occupied by a regular file and an already-open store, exportMarkdown threw
 *      `not a directory: <home>\memory\loci\exports` only AFTER it had written the entry markdown
 *      (`workspace\episode\m_….md`, 1 file on disk). A failing export had already rewritten the projection.
 *   C. Control: `markdown` occupied by a file threw from the top guard with the exports dir untouched.
 * Fix (src/host/store/export.js exportMarkdown): guard BOTH output directories before the first write/mkdir; the
 * summary takes the smallest free epoch-ms suffix (`memory-<ms>.md`, then `+1 ms`, …) and is created with flag `wx`,
 * so an occupied name (file or directory, same process or another) is skipped and never replaced.
 */
const FIXED = 1798400000000;
const writeEntry = (store, scopes, n) =>
  store.write({ ...workspaceFields(scopes), class: 'episode', trustSource: 'user', title: `export entry ${n}`, body: `export entry ${n} body.` });

test('two exports in the same millisecond keep both summaries (second lands at +1 ms) and both returned paths are distinct', (t) => {
  const { store, scopes, paths } = openTestStore(t, {}, { now: () => FIXED });
  writeEntry(store, scopes, 1);
  const realNow = Date.now;
  Date.now = () => FIXED;
  let first; let second;
  try {
    first = exportMarkdown(store, paths);
    writeEntry(store, scopes, 2);
    second = exportMarkdown(store, paths);
  } finally {
    Date.now = realNow;
  }
  assert.equal(first.files, 1);
  assert.equal(second.files, 2);
  assert.equal(basename(first.exportFile), `memory-${FIXED}.md`);
  assert.equal(basename(second.exportFile), `memory-${FIXED + 1}.md`, 'the same-millisecond export takes the next free suffix');
  assert.notEqual(first.exportFile, second.exportFile);
  assert.deepEqual(readdirSync(paths.exports).sort(), [`memory-${FIXED}.md`, `memory-${FIXED + 1}.md`]);
  const firstSummary = readFileSync(first.exportFile, 'utf8');
  const secondSummary = readFileSync(second.exportFile, 'utf8');
  assert.match(firstSummary, /· 1 files · \d+ bytes/);
  assert.match(secondSummary, /· 2 files · \d+ bytes/);
  assert.ok(first.bytes < second.bytes, 'the two summaries describe different exports');
});

test('export summary skips an existing user file and a directory at the candidate names instead of replacing them', (t) => {
  const { store, scopes, paths } = openTestStore(t, {}, { now: () => FIXED });
  writeEntry(store, scopes, 1);
  const occupiedFile = join(paths.exports, `memory-${FIXED}.md`);
  const occupiedDir = join(paths.exports, `memory-${FIXED + 1}.md`);
  writeFileSync(occupiedFile, 'belongs to the user', 'utf8');
  mkdirSync(occupiedDir);
  const realNow = Date.now;
  Date.now = () => FIXED;
  let result;
  try {
    result = exportMarkdown(store, paths);
  } finally {
    Date.now = realNow;
  }
  assert.equal(basename(result.exportFile), `memory-${FIXED + 2}.md`, 'both occupied names are skipped');
  assert.equal(readFileSync(occupiedFile, 'utf8'), 'belongs to the user', 'existing file untouched');
  assert.equal(statSync(occupiedDir).isDirectory(), true, 'directory-shaped candidate still a directory');
  assert.match(readFileSync(result.exportFile, 'utf8'), /# Loci memory export/);
  assert.deepEqual(readdirSync(paths.exports).sort(), [`memory-${FIXED}.md`, `memory-${FIXED + 1}.md`, `memory-${FIXED + 2}.md`]);
});

test('a broken exports path refuses before writing any entry markdown; fixing it lets the same export succeed', (t) => {
  const { store, scopes, paths } = openTestStore(t, {}, { now: () => FIXED });
  writeEntry(store, scopes, 1);
  rmSync(paths.exports, { recursive: true, force: true });
  writeFileSync(paths.exports, 'not a directory', 'utf8');
  assert.throws(() => exportMarkdown(store, paths), /not a directory: .*exports/);
  // Nothing was written under markdown by the failed export: no projection file, no stale-file pruning side effect.
  const mdFiles = [];
  const walk = (dir) => { for (const d of readdirSync(dir, { withFileTypes: true })) { const p = join(dir, d.name); if (d.isDirectory()) walk(p); else mdFiles.push(p); } };
  if (existsSync(paths.markdown)) walk(paths.markdown);
  assert.deepEqual(mdFiles, [], 'failed export left the markdown tree untouched');
  assert.equal(statSync(paths.exports).isFile(), true);
  assert.equal(readFileSync(paths.exports, 'utf8'), 'not a directory');
  // Recover: replace the file with a directory and export again — now both the entry markdown and a summary appear.
  rmSync(paths.exports, { force: true });
  const ok = exportMarkdown(store, paths);
  assert.equal(ok.files, 1);
  assert.equal(existsSync(ok.exportFile), true);
  mdFiles.length = 0;
  walk(paths.markdown);
  assert.equal(mdFiles.length, 1, 'the recovered export writes the entry markdown again');
});

test('control: a broken markdown path still refuses up front and leaves the exports directory untouched', (t) => {
  const { store, scopes, paths } = openTestStore(t, {}, { now: () => FIXED });
  writeEntry(store, scopes, 1);
  const exportsBefore = existsSync(paths.exports) ? readdirSync(paths.exports).sort() : [];
  rmSync(paths.markdown, { recursive: true, force: true });
  writeFileSync(paths.markdown, 'not a directory', 'utf8');
  assert.throws(() => exportMarkdown(store, paths), /not a directory: .*markdown/);
  const exportsAfter = existsSync(paths.exports) ? readdirSync(paths.exports).sort() : [];
  assert.deepEqual(exportsAfter, exportsBefore, 'no summary was written when the markdown guard fires');
  assert.equal(statSync(paths.markdown).isFile(), true);
});

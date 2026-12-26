import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { exportMarkdown, importMarkdown } from '../../src/host/store/export.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 197 (8.6.146) — the bounded Markdown import walker reports what it left unexamined.
 *
 * Observed on the 8.6.145 source (probe-import-walk-r197.mjs, throwaway --home + DSH_HOME, lines 7, cleanup removed):
 *  - `import --dir <home>/memory/loci/deep --json` where deep/l1/l2/l3/l4/l5/note.md sits five directories below the
 *    given dir → exit 0, {"imported":0,"skipped":0,"errors":[]}; plain printed `imported 0 · skipped 0 · errors 0`.
 *  - `import --dir <home>/memory/loci/many --json` where many/d1 holds 1002 .md files and many/d2/extra.md one more
 *    (NTFS lists d1 before d2) → exit 0, {"imported":0,"skipped":1002,"errors":[]}: d2 was never examined.
 *  - control `import --dir <home>/memory/loci/ok --json` (ok/a/b/c/d/note.md, four directories below) → skipped 1.
 * Root cause: export.js walkMarkdown bounds itself (`depth > 4 || out.length > 1000` → return) and returned only the
 * paths found, so a directory turned away by the guard vanished without a word. The bound stays; walkMarkdown now
 * returns {files, truncated} and importMarkdown pushes one non-fatal errors entry `{file: dir, error: <message>}`
 * when truncated. The CLI already prints result.errors (first 10) and reports `errors N`, so plain and --json both
 * carry it; exit stays 0 and reachable files are still imported.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const MSG = 'not every markdown file under this directory was examined: the import walker stops at 4 directory levels or once more than 1000 files have been listed';
const FOREIGN = '# a note\n\nnot a Loci memory document\n';

function nested(base, levels) {
  let dir = base;
  for (const level of levels) dir = join(dir, level);
  mkdirSync(dir, { recursive: true });
  return dir;
}

test('importMarkdown reports the truncation entry; a document beyond the limit is not silently passed over; depth 4 is still reached', (t) => {
  const { store, paths, scopes } = openTestStore(t);
  const written = store.write({ ...workspaceFields(scopes), class: 'episode', trustSource: 'user', title: 'r197 walker source', body: 'Remove nothing without an absolute path assertion.' });
  assert.ok(written?.entry?.id ?? written?.id);
  const exported = exportMarkdown(store, paths);
  assert.ok(exported.files >= 1);
  // take one genuinely generated document (front matter + body) as the payload a user would lose at depth > 4
  function findGenerated(dir) {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, name.name);
      if (name.isDirectory()) { const hit = findGenerated(full); if (hit) return hit; }
      else if (name.name.endsWith('.md') && readFileSync(full, 'utf8').includes('r197 walker source')) return readFileSync(full, 'utf8');
    }
    return null;
  }
  const validDoc = findGenerated(paths.markdown);
  assert.ok(validDoc !== null, 'the exported document is found');

  // deep: one foreign note at the top (counted as skipped) + the valid document five directories down (never examined)
  const deep = join(paths.root, 'r197-deep');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'top.md'), FOREIGN, 'utf8');
  writeFileSync(join(nested(deep, ['l1', 'l2', 'l3', 'l4', 'l5']), 'valid.md'), validDoc, 'utf8');
  const deepResult = importMarkdown(store, paths, { dir: deep });
  assert.deepEqual(deepResult, { imported: 0, skipped: 1, errors: [{ file: deep, error: MSG }] });

  // four directories down: reached, the valid document imports, no truncation entry
  const ok4 = join(paths.root, 'r197-ok4');
  writeFileSync(join(nested(ok4, ['a', 'b', 'c', 'd']), 'valid.md'), validDoc, 'utf8');
  const okResult = importMarkdown(store, paths, { dir: ok4 });
  assert.deepEqual(okResult, { imported: 1, skipped: 0, errors: [] });

  // flat directory: unchanged, no truncation entry
  const flat = join(paths.root, 'r197-flat');
  mkdirSync(flat, { recursive: true });
  writeFileSync(join(flat, 'note.md'), FOREIGN, 'utf8');
  assert.deepEqual(importMarkdown(store, paths, { dir: flat }), { imported: 0, skipped: 1, errors: [] });
});

test('CLI: the truncation entry appears in --json errors and as a stderr line under the errors summary (exit 0)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r197-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const root = join(home, 'memory', 'loci');
  mkdirSync(root, { recursive: true });
  const deep = join(root, 'deep');
  mkdirSync(deep, { recursive: true });
  writeFileSync(join(deep, 'top.md'), FOREIGN, 'utf8');
  writeFileSync(join(nested(deep, ['l1', 'l2', 'l3', 'l4', 'l5']), 'note.md'), FOREIGN, 'utf8');
  const ok4 = join(root, 'ok4');
  writeFileSync(join(nested(ok4, ['a', 'b', 'c', 'd']), 'note.md'), FOREIGN, 'utf8');
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 40_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const plain = run('import', '--dir', deep);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, 'imported 0 · skipped 1 · errors 1\n');
  assert.equal(plain.stderr, `  ${deep}: ${MSG}\n`);
  const json = run('import', '--dir', deep, '--json');
  assert.equal(json.status, 0, json.stderr);
  assert.deepEqual(JSON.parse(json.stdout), { imported: 0, skipped: 1, errors: [{ file: deep, error: MSG }] });
  assert.equal(json.stderr, `  ${deep}: ${MSG}\n`, 'JSON mode prints the same non-fatal error line to stderr as the existing per-file import errors');
  const ok = run('import', '--dir', ok4, '--json');
  assert.equal(ok.status, 0, ok.stderr);
  assert.deepEqual(JSON.parse(ok.stdout), { imported: 0, skipped: 1, errors: [] });
  assert.equal(ok.stderr, '');
  const okPlain = run('import', '--dir', ok4);
  assert.equal(okPlain.status, 0, okPlain.stderr);
  assert.equal(okPlain.stdout, 'imported 0 · skipped 1 · errors 0\n');
  assert.equal(okPlain.stderr, '');
});

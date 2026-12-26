import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { importMarkdown } from '../../src/host/store/export.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 195 (8.6.144) — `import --dir <explicit directory>`: a directory that does not exist (or is a file) is refused.
 *
 * Observed on the 8.6.143 source (probe-import-dir-r195.mjs, throwaway --home + DSH_HOME, lines 15, cleanup removed):
 *  - `import --dir <home>/memory/loci/no-such-dir --json` → exit 0 {"imported":0,"skipped":0,"errors":[]}; plain mode
 *    printed "imported 0 · skipped 0 · errors 0" — a typo'd --dir looked like "nothing to import".
 *  - `import --dir <home>/memory/loci/a-note.md --json` (a file) → the same false success.
 *  - `import --from claude --dir <same missing dir> --json` → exit 1 {"error":"not a directory: …","action":"import"}
 *    (importPeer already refused it); `import --dir <missing dir outside the memory root>` → exit 1 refusal; no --dir
 *    on a fresh home → exit 0 imported 0 (the default projection directory simply does not exist yet).
 * Fix: importMarkdown (src/host/store/export.js) throws `not a directory: <dir>` for an explicit options.dir that is
 * missing or not a directory — the same wording importPeer uses — and the CLI's existing catch reports it cleanly
 * (`import failed: not a directory: <dir>` / {error, action:'import'}, exit 1). The default projection directory stays
 * lenient. POST /api/loci/export {action:'import'} (src/host/api/routes.js) now catches a refused/missing directory and
 * returns 400 {error} like /api/loci/import-peer instead of letting it escape (or reporting false success).
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function cliHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r195-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home },
      timeout: 40_000,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { home, run };
}

test('CLI: an explicit --dir that is missing or a file is import failed: not a directory (exit 1), not a false success', (t) => {
  const { home, run } = cliHome(t);
  // fresh home, no export yet: the default projection import stays lenient (nothing exported → nothing to import)
  const defaultPlain = run('import');
  assert.equal(defaultPlain.status, 0, defaultPlain.stderr);
  assert.equal(defaultPlain.stdout, 'imported 0 · skipped 0 · errors 0\n');
  assert.equal(defaultPlain.stderr, '');
  const defaultJson = run('import', '--json');
  assert.equal(defaultJson.status, 0, defaultJson.stderr);
  assert.deepEqual(JSON.parse(defaultJson.stdout), { imported: 0, skipped: 0, errors: [] });

  const root = join(home, 'memory', 'loci');
  mkdirSync(root, { recursive: true });
  const missingInside = join(root, 'no-such-dir');
  const fileInside = join(root, 'a-note.md');
  writeFileSync(fileInside, '# just a note\n\nnot a memory document\n', 'utf8');
  const emptyExisting = join(root, 'empty-import-dir');
  mkdirSync(emptyExisting, { recursive: true });
  const missingOutside = join(home, 'no-such-dir-outside');

  for (const dir of [missingInside, fileInside]) {
    const plain = run('import', '--dir', dir);
    assert.equal(plain.status, 1, JSON.stringify(dir));
    assert.equal(plain.stdout, '');
    assert.equal(plain.stderr, `import failed: not a directory: ${dir}\n`);
    assert.ok(!plain.stderr.includes('file:///') && !plain.stderr.includes('    at ') && !plain.stderr.includes('throw new'));
    const json = run('import', '--dir', dir, '--json');
    assert.equal(json.status, 1, JSON.stringify(dir));
    assert.equal(json.stderr, '');
    assert.deepEqual(JSON.parse(json.stdout), { error: `not a directory: ${dir}`, action: 'import' });
    // the peer-format bridge already refused the same target; both paths now speak the same wording
    const peer = run('import', '--from', 'claude', '--dir', dir, '--json');
    assert.equal(peer.status, 1);
    assert.deepEqual(JSON.parse(peer.stdout), { error: `not a directory: ${dir}`, action: 'import' });
  }
  // a real (empty) directory inside the memory root still imports zero successfully
  const okPlain = run('import', '--dir', emptyExisting);
  assert.equal(okPlain.status, 0, okPlain.stderr);
  assert.equal(okPlain.stdout, 'imported 0 · skipped 0 · errors 0\n');
  assert.equal(okPlain.stderr, '');
  const okJson = run('import', '--dir', emptyExisting, '--json');
  assert.equal(okJson.status, 0, okJson.stderr);
  assert.deepEqual(JSON.parse(okJson.stdout), { imported: 0, skipped: 0, errors: [] });
  // the path guard still answers first for a directory outside the memory root (r191 contract unchanged)
  const outside = run('import', '--dir', missingOutside, '--json');
  assert.equal(outside.status, 1);
  assert.equal(outside.stderr, '');
  const parsedOutside = JSON.parse(outside.stdout);
  assert.equal(parsedOutside.action, 'import');
  assert.ok(parsedOutside.error.startsWith('refusing path outside '));
  assert.ok(parsedOutside.error.includes(missingOutside));
});

test('importMarkdown refuses an explicit missing/file dir with the peer wording; the default projection dir stays lenient', (t) => {
  const { store, paths, scopes } = openTestStore(t);
  const entry = store.write({ ...workspaceFields(scopes), class: 'episode', trustSource: 'user', title: 'r195 import note', body: 'Remove nothing without an absolute path assertion.' });
  assert.ok(entry?.entry?.id ?? entry?.id);
  const missing = join(paths.root, 'r195-no-such-dir');
  const file = join(paths.root, 'r195-note.md');
  writeFileSync(file, '# note\n', 'utf8');
  assert.throws(() => importMarkdown(store, paths, { dir: missing }), new RegExp(`not a directory: ${missing.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  assert.throws(() => importMarkdown(store, paths, { dir: file }), /not a directory: /);
  // no explicit dir: before the first export the projection directory may not exist and that is not an error
  const def = importMarkdown(store, paths);
  assert.deepEqual(def, { imported: 0, skipped: 0, errors: [] });
  const empty = join(paths.root, 'r195-empty-dir');
  mkdirSync(empty, { recursive: true });
  assert.deepEqual(importMarkdown(store, paths, { dir: empty }), { imported: 0, skipped: 0, errors: [] });
});

test('POST /api/loci/export {action:"import"} reports a missing/refused directory as 400 {error} instead of throwing or false success', async (t) => {
  const { store, paths } = openTestStore(t);
  const routes = new Map();
  const ctx = {
    get: (name) => (name === 'connection' ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } } : undefined),
  };
  registerApiRoutes(ctx, { store, paths, config: effectiveConfig({}), log: undefined, updates: undefined, version: '8.6.144' });
  const post = async (value) => {
    const handler = routes.get('/api/loci/export');
    assert.ok(handler, '/api/loci/export must be mounted');
    const response = await handler(new Request('http://local/api/loci/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }));
    return { status: response.status, body: await response.json() };
  };
  const missing = join(paths.root, 'r195-api-no-such-dir');
  const refused = await post({ action: 'import', dir: missing, scopeLabel: 'r195' });
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body, { error: `not a directory: ${missing}` });
  const outside = await post({ action: 'import', dir: join(paths.root, '..', 'elsewhere'), scopeLabel: 'r195' });
  assert.equal(outside.status, 400);
  assert.match(outside.body.error, /refusing path outside/);
  const empty = join(paths.root, 'r195-api-empty-dir');
  mkdirSync(empty, { recursive: true });
  const ok = await post({ action: 'import', dir: empty, scopeLabel: 'r195' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, { imported: 0, skipped: 0, errors: [] });
  const defaultImport = await post({ action: 'import', scopeLabel: 'r195' });
  assert.equal(defaultImport.status, 200);
  assert.equal(defaultImport.body.errors.length, 0);
});

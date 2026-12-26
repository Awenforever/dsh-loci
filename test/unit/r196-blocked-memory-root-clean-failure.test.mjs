import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { exportMarkdown } from '../../src/host/store/export.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 196 (8.6.145) — failures while preparing the memory root or opening the store are reported cleanly.
 *
 * Observed on the 8.6.144 source (probe-export-dir-r196.mjs, throwaway --home + DSH_HOME, 18 lines, cleanup removed):
 * with `memory/loci/markdown` (or exports / backups) occupied by a regular file, `ensureMemoryRoot`'s mkdirSync threw
 * a raw EEXIST before any command ran: `export --json`, `export`, `stats --json`, `import`, `snapshot` all exited 1
 * with a Node source line + stack on stderr and empty stdout (no JSON even with --json). With `memory.db` being a
 * directory, `new Store(...)` threw `unable to open database file` with the same raw stack.
 * Fix: ensureMemoryRoot (src/host/paths.js) throws `not a directory: <dir>` for an occupied path (same wording as the
 * import/export guards); exportMarkdown guards its markdown/exports dirs the same way; the CLI dispatch is wrapped in
 * one top-level try/catch that reports anything escaping a command handler as `<command> failed: <message>` (plain,
 * stderr, stdout empty) or {error, action: <command>} (--json, stderr empty), exit 1; POST /api/loci/export's export
 * branch returns 400 {error} like its import branch.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function cliHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r196-'));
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
const noStack = (s) => !s.includes('file:///') && !s.includes('    at ') && !s.includes('throw new') && !/\bnode:[a-z]+:\d+/.test(s);

test('ensureMemoryRoot creates the four directories and refuses a regular file sitting where one belongs', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r196-paths-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const fresh = join(home, 'fresh-root');
  assert.equal(ensureMemoryRoot(fresh), fresh);
  for (const name of ['', 'backups', 'exports', 'markdown']) {
    const dir = name === '' ? fresh : join(fresh, name);
    assert.ok(existsSync(dir), `${name || 'root'} must be created`);
    assert.equal(statSync(dir).isDirectory(), true);
  }
  for (const name of ['backups', 'exports', 'markdown']) {
    const root = join(home, `blocked-${name}`);
    mkdirSync(root, { recursive: true });
    const occupied = join(root, name);
    writeFileSync(occupied, 'not a directory\n', 'utf8');
    assert.throws(() => ensureMemoryRoot(root), new RegExp(`^Error: not a directory: ${occupied.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  }
  // the root itself as a regular file
  const rootFile = join(home, 'root-is-a-file');
  writeFileSync(rootFile, 'not a directory\n', 'utf8');
  assert.throws(() => ensureMemoryRoot(rootFile), /not a directory: /);
});

test('CLI: a blocked memory directory or an unopenable store is one clean failed: line / {error, action} — never a stack', (t) => {
  // one throwaway home per occupied name: ensureMemoryRoot checks backups → exports → markdown in that order, so a
  // shared home would report the first blocked path for every later case.
  const blockedHome = (name) => {
    const { home, run } = cliHome(t);
    const root = join(home, 'memory', 'loci');
    mkdirSync(root, { recursive: true });
    const blocked = join(root, name);
    writeFileSync(blocked, 'not a directory\n', 'utf8');
    return { blocked, run };
  };
  for (const name of ['backups', 'exports', 'markdown']) {
    const { run, blocked } = blockedHome(name);
    const expected = `not a directory: ${blocked}`;
    // every earlier directory in ensureMemoryRoot's order is a real directory now, so the first missing one is this file
    const plain = run('export');
    assert.equal(plain.status, 1, name);
    assert.equal(plain.stdout, '');
    assert.equal(plain.stderr, `export failed: ${expected}\n`, name);
    assert.ok(noStack(plain.stderr), name + ' plain stderr has no stack');
    const json = run('export', '--json');
    assert.equal(json.status, 1, name);
    assert.equal(json.stderr, '', name + ' json stderr empty');
    assert.deepEqual(JSON.parse(json.stdout), { error: expected, action: 'export' });
    assert.ok(noStack(json.stdout), name + ' json stdout has no stack');
  }
  // command-specific fallbacks share the same shape: stats, import, snapshot (json) / stats, import (plain)
  const mdOnly = blockedHome('markdown');
  const mdBlocked = mdOnly.blocked;
  const run = mdOnly.run;
  const cases = [
    [['stats', '--json'], { action: 'stats', error: `not a directory: ${mdBlocked}` }],
    [['snapshot', '--label', 'x', '--json'], { action: 'snapshot', error: `not a directory: ${mdBlocked}` }],
    [['import', '--json'], { action: 'import', error: `not a directory: ${mdBlocked}` }],
    [['import', '--dir', mdBlocked, '--json'], { action: 'import', error: `not a directory: ${mdBlocked}` }],
    [['stats'], null, `stats failed: not a directory: ${mdBlocked}\n`],
    [['import'], null, `import failed: not a directory: ${mdBlocked}\n`],
  ];
  for (const [args, parsed, stderr] of cases) {
    const r = run(...args);
    assert.equal(r.status, 1, args.join(' '));
    if (parsed) {
      assert.equal(r.stderr, '', args.join(' '));
      assert.deepEqual(JSON.parse(r.stdout), parsed);
    } else {
      assert.equal(r.stdout, '', args.join(' '));
      assert.equal(r.stderr, stderr);
    }
    assert.ok(noStack(r.stderr) && noStack(r.stdout), args.join(' ') + ' has no stack');
  }
  // memory.db as a directory: ensureMemoryRoot passes, opening the store fails -> same clean report
  const home2 = mkdtempSync(join(tmpdir(), 'loci-r196-db-'));
  t.after(() => rmSync(home2, { recursive: true, force: true }));
  mkdirSync(join(home2, 'memory', 'loci', 'memory.db'), { recursive: true });
  const run2 = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home2], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home2 }, timeout: 40_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const dbJson = run2('export', '--json');
  assert.equal(dbJson.status, 1);
  assert.equal(dbJson.stderr, '');
  assert.ok(noStack(dbJson.stdout));
  const dbParsed = JSON.parse(dbJson.stdout);
  assert.equal(dbParsed.action, 'export');
  assert.equal(typeof dbParsed.error, 'string');
  assert.ok(dbParsed.error.length > 0 && !dbParsed.error.includes('\n'));
  const dbPlain = run2('export');
  assert.equal(dbPlain.status, 1);
  assert.equal(dbPlain.stdout, '');
  assert.ok(dbPlain.stderr.startsWith('export failed: ') && dbPlain.stderr.endsWith('\n') && dbPlain.stderr.split('\n').length === 2, JSON.stringify(dbPlain.stderr));
  assert.ok(dbPlain.stderr.slice('export failed: '.length).trim() === dbParsed.error, 'plain and --json carry the same message');
  assert.ok(noStack(dbPlain.stderr));
  const dbStats = run2('stats', '--json');
  assert.equal(dbStats.status, 1);
  assert.equal(JSON.parse(dbStats.stdout).action, 'stats');
});

test('exportMarkdown refuses an occupied markdown/exports dir with not a directory: <dir>; the route returns 400 {error}', async (t) => {
  const { store, paths, scopes } = openTestStore(t);
  const written = store.write({ ...workspaceFields(scopes), class: 'episode', trustSource: 'user', title: 'r196 export note', body: 'Remove nothing without an absolute path assertion.' });
  assert.ok(written?.entry?.id ?? written?.id);
  const mdFile = join(paths.root, 'r196-md-is-a-file');
  writeFileSync(mdFile, 'not a directory\n', 'utf8');
  const mdPaths = { ...paths, markdown: mdFile };
  assert.throws(() => exportMarkdown(store, mdPaths), new RegExp(`^Error: not a directory: ${mdFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  const exportsFile = join(paths.root, 'r196-exports-is-a-file');
  writeFileSync(exportsFile, 'not a directory\n', 'utf8');
  const exPaths = { ...paths, exports: exportsFile };
  assert.throws(() => exportMarkdown(store, exPaths), new RegExp(`^Error: not a directory: ${exportsFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`));
  // a normal export through the same function still succeeds
  const ok = exportMarkdown(store, paths);
  assert.ok(ok.files >= 1 && ok.errors === undefined);

  const routes = new Map();
  const ctx = {
    get: (name) => (name === 'connection' ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } } : undefined),
  };
  registerApiRoutes(ctx, { store, paths: mdPaths, config: effectiveConfig({}), log: undefined, updates: undefined, version: '8.6.145' });
  const post = async (value) => {
    const handler = routes.get('/api/loci/export');
    assert.ok(handler, '/api/loci/export must be mounted');
    const response = await handler(new Request('http://local/api/loci/export', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }));
    return { status: response.status, body: await response.json() };
  };
  const refused = await post({});
  assert.equal(refused.status, 400);
  assert.deepEqual(refused.body, { error: `not a directory: ${mdFile}` });
  // swap in paths whose exports dir is a file but whose markdown dir is real: the export fails late and still returns 400
  registerApiRoutes(ctx, { store, paths: exPaths, config: effectiveConfig({}), log: undefined, updates: undefined, version: '8.6.145' });
  const late = await post({});
  assert.equal(late.status, 400);
  assert.deepEqual(late.body, { error: `not a directory: ${exportsFile}` });
  // with working paths the same route answers 200 with the export summary
  registerApiRoutes(ctx, { store, paths, config: effectiveConfig({}), log: undefined, updates: undefined, version: '8.6.145' });
  const good = await post({});
  assert.equal(good.status, 200);
  assert.equal(typeof good.body.files, 'number');
  assert.equal(typeof good.body.exportFile, 'string');
});

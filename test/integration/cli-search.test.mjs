import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * CLI search scope (2026-12-20, E142).
 *
 * `dsh-loci search` defaults to the current directory's scope (the same restriction the model's recall has), but a
 * person running it from an unrelated folder used to see "total=0" with no hint that their memories live in another
 * workspace scope. `--all` searches every scope, and the empty result now says so. Flag values (--home, --as-of) must
 * never become part of the query text.
 */
const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function seed(home) {
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.5.0' });
  const ownerScopes = resolveScopes({ sessionId: 'owner-session', cwd: home });
  const written = store.write({
    scope: 'workspace',
    scopeKey: ownerScopes.workspace,
    scopeLabel: ownerScopes.labels.workspace,
    class: 'procedure',
    trustSource: 'user',
    title: '判定 DSH 插件 engines.dsh 门禁：必须按 includePrerelease:true 复算',
    body: '用 semver.satisfies 并带 includePrerelease 选项，0.3.0-rc.2 才能通过 >=0.3.0-rc.1 <0.3.0。',
  });
  store.close();
  return { id: written.entry.id, scopeKey: ownerScopes.workspace };
}

function runCli(args) {
  try {
    return { code: 0, stdout: execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 }) };
  } catch (error) {
    return { code: error.status ?? 1, stdout: String(error.stdout ?? ''), stderr: String(error.stderr ?? '') };
  }
}

test('search defaults to the current directory scope and says how to reach memories stored elsewhere', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-search-scope-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { id } = seed(home);
  const scoped = runCli(['search', 'engines.dsh', 'semver', '--home', home, '--json']);
  assert.equal(scoped.code, 0, scoped.stderr);
  const parsed = JSON.parse(scoped.stdout);
  assert.equal(parsed.total, 0, 'the seeded memory lives in another workspace scope');
  assert.equal(parsed.scope, 'cwd');
  for (const hit of parsed.hits) assert.notEqual(hit.id, id);
  const text = runCli(['search', 'engines.dsh', 'semver', '--home', home]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /total=0/);
  assert.match(text.stdout, /Pass --all to search every scope/, 'an empty scoped result must not look like an empty store');
});

test('search --all finds memories in every scope and still ranks the right one first', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-search-all-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { id } = seed(home);
  for (const query of ['engines.dsh semver 门禁', 'includePrerelease semver satisfies']) {
    const result = runCli(['search', query, '--all', '--home', home, '--json']);
    assert.equal(result.code, 0, result.stderr);
    const parsed = JSON.parse(result.stdout);
    assert.equal(parsed.scope, 'all');
    assert.ok(parsed.total >= 1, `${query} should be found with --all`);
    assert.equal(parsed.hits[0].id, id, `${query} → top hit is the seeded procedure`);
  }
  const text = runCli(['search', 'engines.dsh semver', '--all', '--home', home]);
  assert.equal(text.code, 0, text.stderr);
  assert.match(text.stdout, /all scopes/);
  assert.match(text.stdout, /engines\.dsh/);
});

test('flag values (--as-of, --home) are not swallowed into the query text', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-search-flags-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { id } = seed(home);
  // Before the fix the query became "semver 2099-01-01": the date tokens sank the coverage below the admission bar.
  // The date is in the future so the as-of filter itself keeps the just-written entry.
  const dated = runCli(['search', 'semver', '--all', '--as-of', '2099-01-01', '--home', home, '--json']);
  assert.equal(dated.code, 0, dated.stderr);
  const parsed = JSON.parse(dated.stdout);
  assert.ok(parsed.total >= 1, 'the --as-of value must not pollute the query');
  assert.equal(parsed.hits[0].id, id);
});

test('help lists the --all option for search', () => {
  const result = runCli(['help']);
  assert.match(result.stdout, /search <query> \[--all\] \[--as-of <iso>\]/);
  assert.match(result.stdout, /--all searches every scope in the store/);
});

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout, resolveMemoryRoot } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { exportMarkdown, importMarkdown } from '../../src/host/store/export.js';
import { Store } from '../../src/host/store/store.js';

/** A store in its own temporary home. */
function freshStore(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-export-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({}), pluginVersion: '1.3.0' });
  t.after(() => {
    try {
      store.close();
    } catch {
      /* already closed */
    }
    rmSync(home, { recursive: true, force: true });
  });
  return { store, paths, home };
}

test('export then import round-trips the entries the user had', (t) => {
  const { store, paths, home } = freshStore(t);
  const scopes = resolveScopes({ sessionId: 'export', cwd: join(home, 'project-a') });
  store.write({
    scope: 'workspace',
    scopeKey: scopes.workspace,
    scopeLabel: scopes.labels.workspace,
    class: 'boundary',
    trustSource: 'user',
    title: '删除前必须做路径断言',
    body: '任何删除动作之前先校验绝对路径与白名单根。',
    tags: ['安全'],
    entities: ['删除'],
  });
  store.write({
    scope: 'workspace',
    scopeKey: scopes.workspace,
    scopeLabel: scopes.labels.workspace,
    class: 'episode',
    trustSource: 'user',
    title: '生产机是 prod-01',
    body: '禁止在生产机直接执行迁移脚本。',
  });

  const exported = exportMarkdown(store, paths);
  assert.equal(exported.files, 2, 'both entries are written as documents');
  assert.ok(existsSync(paths.markdown), 'entries live under markdown/');
  assert.ok(readdirSync(paths.markdown).length > 0);

  // The regression: this used to read exports/ (a one-line summary) and import 0.
  const result = importMarkdown(store, paths);
  assert.equal(result.imported, 2, 'a fresh import must find the exported documents');
  assert.deepEqual(result.errors, []);

  const rows = store.db
    .prepare("SELECT title, scope_key, trust_source, status, class, path, lineage FROM memory WHERE status = 'active' AND deleted_at IS NULL")
    .all();
  const imported = rows.filter((row) => row.trust_source === 'import');
  assert.equal(imported.length, 2, 'every imported row lands writeable, whatever its source status was');

  // What the round trip has to preserve. Losing `class` demoted every boundary to an episode, and losing `path` left the
  // entry with no place in the tree — neither failure was visible from an import count.
  const boundary = imported.find((row) => row.title.includes('删除前必须'));
  assert.equal(boundary.class, 'boundary', 'a boundary must not come back as an episode');
  assert.ok(boundary.path !== null && boundary.path.length > 0, 'an imported entry gets a real location of its own');
  assert.equal(JSON.parse(boundary.lineage ?? '{}').derivesFrom?.kind, 'import', 'the import is recorded as ancestry');

  assert.ok(imported.every((row) => row.scope_key === scopes.workspace), 'the original scope is restored');
});

test('import honours an explicit directory and skips foreign markdown', (t) => {
  const { store, paths } = freshStore(t);
  // A directory must be inside the data root; that guard is what keeps a typo
  // from reading the user's whole disk.
  const dir = join(paths.root, 'manual-import');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'not-ours.md'), '# just a note\n\nno front matter here\n', 'utf8');

  const result = importMarkdown(store, paths, { dir });
  assert.equal(result.imported, 0);
  assert.equal(result.skipped, 1, 'a file without our front matter is skipped, not imported');
});

test('an import cannot escape the data directory', (t) => {
  const { store, paths, home } = freshStore(t);
  assert.throws(() => importMarkdown(store, paths, { dir: join(home, '..', 'elsewhere') }), /refusing path outside/);
});

test('exported front matter keeps the scope key so a re-import lands in the same place', (t) => {
  const { store, paths, home } = freshStore(t);
  const scopes = resolveScopes({ sessionId: 'x', cwd: join(home, 'project-b') });
  store.write({
    scope: 'project',
    scopeKey: scopes.project,
    scopeLabel: scopes.labels.project,
    class: 'procedure',
    trustSource: 'user',
    title: '发布顺序',
    body: 'staging → canary → 全量。',
  });
  exportMarkdown(store, paths);
  const files = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, name.name);
      if (name.isDirectory()) walk(path);
      else files.push(path);
    }
  };
  walk(paths.markdown);
  const text = readFileSync(files[0], 'utf8');
  // Front matter values are JSON-quoted by `scalar()`.
  assert.match(text, /scope: "project"/);
  assert.ok(text.includes(scopes.project), 'the original scope key is written into the front matter');
});

test('export writes each entry under its class directory, not under unknown/', (t) => {
  const { store, paths, home } = freshStore(t);
  const scopes = resolveScopes({ sessionId: 'export-class', cwd: join(home, 'project-c') });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'user', evidence: 'e' };
  const boundary = store.write({ ...fields, class: 'boundary', title: '边界导出', body: '正文', constraint: '必须导出' });
  const episode = store.write({ ...fields, class: 'episode', title: '经过导出', body: '正文' });
  const procedure = store.write({ ...fields, class: 'procedure', title: '流程导出', body: '正文', goal: 'g', steps: ['一'], outcomeKey: 'o', verifyCmd: 'node --version' });
  const exported = exportMarkdown(store, paths);
  assert.equal(exported.files, 3);
  const scopeDir = readdirSync(paths.markdown);
  assert.equal(scopeDir.includes('unknown'), false, 'the retired kind field must not turn every class into unknown/');
  const scopeName = scopeDir.find((name) => !name.startsWith('.'));
  const classes = readdirSync(join(paths.markdown, scopeName)).sort();
  assert.deepEqual(classes, ['boundary', 'episode', 'procedure']);
  assert.ok(existsSync(join(paths.markdown, scopeName, 'boundary', `${boundary.entry.id}.md`)));
  assert.ok(existsSync(join(paths.markdown, scopeName, 'episode', `${episode.entry.id}.md`)));
  assert.ok(existsSync(join(paths.markdown, scopeName, 'procedure', `${procedure.entry.id}.md`)));
});

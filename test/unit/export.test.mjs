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

/**
 * Round 86 (8.6.44) — the projection keeps what a memory says beyond its envelope: a boundary's strength, exceptions
 * and constraint (when_condition), a procedure's goal / outcome key / steps / verify command, and an episode's when /
 * attempt / outcome / next. Before this, export → import silently reset all of them to defaults.
 */
test('R86: export then import keeps class-specific fields for boundary, procedure and episode', (t) => {
  const { store, paths, home } = freshStore(t);
  const scopes = resolveScopes({ sessionId: 'export-fields', cwd: join(home, 'project-f') });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'user' };
  store.write({ ...fields, class: 'boundary', title: '导出字段边界', body: '边界正文', whenCondition: 'must keep off-hours deploys', strength: 'soft', exceptions: ['annual audit waiver', 'canary window'] });
  store.write({ ...fields, class: 'procedure', title: '导出字段流程', body: '流程正文', goal: 'ship safely', outcomeKey: 'deployed with evidence', steps: ['staging smoke', 'canary five percent', 'full rollout'], verifyCmd: 'node --version' });
  store.write({ ...fields, class: 'episode', title: '导出字段经历', body: '经历正文', whenCondition: 'when deploying on a friday', attempt: 'pushed straight to main', outcome: 'reviewers rejected the change', next: 'use a canary and wait' });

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
  const textOf = (title) => readFileSync(files.find((file) => readFileSync(file, 'utf8').includes(title)), 'utf8');
  const boundaryText = textOf('导出字段边界');
  assert.ok(boundaryText.includes('strength: "soft"'), 'boundary strength is projected');
  assert.ok(boundaryText.includes('exceptions: ["annual audit waiver", "canary window"]'), 'boundary exceptions are projected');
  assert.ok(boundaryText.includes('when_condition: "must keep off-hours deploys"'), 'boundary constraint is projected');
  const procedureText = textOf('导出字段流程');
  assert.ok(procedureText.includes('goal: "ship safely"'));
  assert.ok(procedureText.includes('outcome_key: "deployed with evidence"'));
  assert.ok(procedureText.includes('steps: ["staging smoke", "canary five percent", "full rollout"]'));
  assert.ok(procedureText.includes('verify_cmd: "node --version"'), 'the verify command is exported as text only');
  const episodeText = textOf('导出字段经历');
  assert.ok(episodeText.includes('when_condition: "when deploying on a friday"'));
  assert.ok(episodeText.includes('attempt: "pushed straight to main"'));
  assert.ok(episodeText.includes('outcome: "reviewers rejected the change"'));
  assert.ok(episodeText.includes('next: "use a canary and wait"'));

  const result = importMarkdown(store, paths);
  assert.equal(result.imported, 3, 'all three documents import');
  assert.deepEqual(result.errors, []);
  const imported = store.db.prepare("SELECT id, title FROM memory WHERE trust_source = 'import' AND deleted_at IS NULL").all();
  const byTitle = new Map(imported.map((row) => [row.title, store.get(row.id).entry]));
  const boundary = byTitle.get('导出字段边界');
  assert.ok(boundary, 'the imported boundary exists');
  assert.equal(boundary.class, 'boundary');
  assert.equal(boundary.strength, 'soft', 'the imported boundary is not reset to hard');
  assert.deepEqual(boundary.exceptions, ['annual audit waiver', 'canary window'], 'the carve-outs survive the round trip');
  assert.equal(boundary.whenCondition, 'must keep off-hours deploys', 'the constraint survives the round trip');
  const procedure = byTitle.get('导出字段流程');
  assert.ok(procedure, 'the imported procedure exists');
  assert.equal(procedure.class, 'procedure');
  assert.equal(procedure.goal, 'ship safely');
  assert.equal(procedure.outcomeKey, 'deployed with evidence');
  assert.deepEqual(procedure.steps, ['staging smoke', 'canary five percent', 'full rollout']);
  assert.equal(procedure.verifyCmd, 'node --version', 'the verify command is stored as text and was not executed by the import');
  const episode = byTitle.get('导出字段经历');
  assert.ok(episode, 'the imported episode exists');
  assert.equal(episode.class, 'episode');
  assert.equal(episode.whenCondition, 'when deploying on a friday');
  assert.equal(episode.attempt, 'pushed straight to main');
  assert.equal(episode.outcome, 'reviewers rejected the change');
  assert.equal(episode.next, 'use a canary and wait');
});

/**
 * Round 86 (8.6.44): a legacy boundary whose stored exceptions contain a line break cannot be written as a new
 * boundary revision (Store gate, 8.6.42/8.6.43). Import must report that one document and keep going — before this,
 * the whole ≤200-entry batch failed as '<batch>' and the other files in it were rolled back.
 */
test('R86: a legacy boundary with multi-line exceptions is reported per file and skipped while clean files still import', (t) => {
  const { store, paths, home } = freshStore(t);
  const scopes = resolveScopes({ sessionId: 'export-legacy', cwd: join(home, 'project-g') });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'user' };
  const legacy = store.write({ ...fields, class: 'boundary', title: '遗留多行例外边界', body: '边界正文', whenCondition: 'must keep legacy rule', exceptions: ['placeholder'] }).entry;
  store.db.prepare('UPDATE memory SET exceptions = ? WHERE id = ?').run(JSON.stringify(['legacy line\nsecond line', 'keep']), legacy.id);
  store.write({ ...fields, class: 'episode', title: '干净导入经历', body: '经历正文', attempt: 'did the thing' });
  exportMarkdown(store, paths);

  const result = importMarkdown(store, paths);
  assert.equal(result.imported, 1, 'the clean episode still imports in the same run');
  assert.equal(result.skipped, 1, 'the legacy boundary document is skipped');
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].error, 'exceptions must be single-line strings; pass one exception per array item');
  assert.match(result.errors[0].file, /\.md$/);
  assert.ok(result.errors[0].file.includes(legacy.id), 'the error names the offending document');
  const importedRows = store.db.prepare("SELECT id, title FROM memory WHERE trust_source = 'import' AND deleted_at IS NULL").all();
  assert.equal(importedRows.some((row) => row.title === '遗留多行例外边界'), false, 'the legacy boundary is not silently rewritten');
  assert.equal(importedRows.some((row) => row.title === '干净导入经历'), true);
  assert.deepEqual(store.get(legacy.id).entry.exceptions, ['legacy line\nsecond line', 'keep'], 'the original legacy row is untouched');
});

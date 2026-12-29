import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 233 (8.6.182) — the remaining read-only CLI diagnostics must not create `memory.db` on a fresh home.
 *
 * 8.6.181 fixed `procedure-tree` and `verify-preview`; the same probe then showed that `stats`, `review`, `journal`,
 * `search` and `export` still opened the store without `{ readOnly: true }`, so asking a read-only question on a fresh
 * `--home` created/migrated `memory.db`. Those commands now use the `nullWhenMissing` path and handle the `null`
 * store a missing database hands them (zero counts / empty page / empty export projection); an existing database keeps
 * its previous open mode, so WAL/rollback behaviour is unchanged. `export` still writes its normal empty exports
 * summary file (it is the export command's job); it no longer creates `memory.db`. These tests spawn the real CLI with
 * an intentionally non-existent `--home` and `DSH_HOME`, and never touch the default home.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const freshHome = () => {
  const parent = mkdtempSync(join(tmpdir(), 'loci-r233-'));
  return { parent, home: join(parent, 'fresh-home') };
};
const runCli = (args, home) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    timeout: 30_000,
  });

test('stats / review / journal on a fresh home answer zeroes (JSON and human), exit 0, and create no memory.db', () => {
  const cases = [
    ['stats', ['stats', '--json']],
    ['stats human', ['stats']],
    ['review', ['review', '--json']],
    ['review --all', ['review', '--all', '--json']],
    ['review human', ['review']],
    ['journal', ['journal', '--json']],
    ['journal human', ['journal']],
  ];
  for (const [label, args] of cases) {
    const { parent, home } = freshHome();
    try {
      const r = runCli(args, home);
      assert.equal(r.status, 0, `${label} exit 0; stderr: ${r.stderr}`);
      assert.equal(r.stderr, '', `${label} no stderr`);
      assert.doesNotMatch(r.stdout + r.stderr, /Cannot read properties of null|at .+:\d+:\d+/);
      if (args.includes('--json')) {
        const v = JSON.parse(r.stdout);
        if (label === 'stats') {
          assert.equal(v.schemaVersion, 23);
          assert.equal(v.indexRev, 1);
          assert.equal(v.revisions, 0);
          assert.equal(v.heads, 0);
          assert.deepEqual(v.byStatus, {});
          assert.deepEqual(v.byKind, {});
          assert.equal(v.withheld, 0);
          assert.equal(v.lastInjection, null);
          assert.equal(v.dbBytes, 0);
          assert.deepEqual(v.injections, []);
          assert.equal(v.vector.mode, 'off');
        } else if (label.startsWith('review')) {
          assert.deepEqual(v, {
            scope: label === 'review --all' ? '(all scopes)' : 'dsh-loci',
            withheld: { entries: [], total: 0 },
            archived: { entries: [], total: 0 },
          });
        } else {
          assert.deepEqual(v, { rows: [], muNow: 0, withheld: 0, archived: 0 });
        }
      }
      assert.equal(existsSync(join(home, 'memory', 'loci', 'memory.db')), false, `${label} must not create memory.db`);
      assert.equal(existsSync(join(home, 'memory')), false, `${label} leaves the fresh home untouched`);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
});

test('search and export on a fresh home work without creating memory.db; bad cursor still exits 2; export writes only its empty summary', () => {
  for (const json of [true, false]) {
    const { parent, home } = freshHome();
    try {
      const args = json ? ['search', 'x', '--json'] : ['search', 'x'];
      const r = runCli(args, home);
      assert.equal(r.status, 0, `search exit 0 (json=${json}); stderr: ${r.stderr}`);
      assert.equal(r.stderr, '');
      if (json) {
        assert.deepEqual(JSON.parse(r.stdout), {
          total: 0, matchedTotal: 0, partial: false, returned: 0, limit: 20, hasMore: false,
          cursor: null, channels: [], tookMs: 0, hits: [], asOf: null, scope: 'cwd',
        });
      } else {
        assert.match(r.stdout, /^total=0 matched=0 partial=false took=0ms/);
      }
      assert.equal(existsSync(join(home, 'memory')), false, 'search must not create the memory directory');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
  {
    const { parent, home } = freshHome();
    try {
      const bad = runCli(['search', 'x', '--cursor', 'zzz', '--json'], home);
      assert.equal(bad.status, 2, 'invalid cursor still reports usage error');
      assert.match(bad.stderr, /invalid cursor/);
      assert.equal(existsSync(join(home, 'memory')), false, 'invalid-cursor search creates nothing');
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
  for (const json of [true, false]) {
    const { parent, home } = freshHome();
    try {
      const r = runCli(json ? ['export', '--json'] : ['export'], home);
      assert.equal(r.status, 0, `export exit 0 (json=${json}); stderr: ${r.stderr}`);
      assert.equal(r.stderr, '');
      assert.equal(existsSync(join(home, 'memory', 'loci', 'memory.db')), false, 'export must not create memory.db');
      if (json) {
        const v = JSON.parse(r.stdout);
        assert.equal(v.files, 0);
        assert.equal(v.bytes, 0);
        assert.equal(v.staleRemoved, 0);
        assert.equal(existsSync(v.exportFile), true, 'empty exports summary written');
      } else {
        assert.match(r.stdout, /^wrote 0 files \(0 bytes\) · /);
      }
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  }
});

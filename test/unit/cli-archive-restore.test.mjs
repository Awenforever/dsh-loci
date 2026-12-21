import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 71 — the CLI counterpart of the panel's Archive / Restore: `dsh-loci archive <id> [--reason] [--json]` and
 * `dsh-loci restore <id> [--reason] [--json]`. Reversible, no revision written, repeated archive keeps the original
 * archived_at, restore records the closed absence interval (schema v23) and refuses an entry that is not archived; the
 * loop closes the boundary algebra story — a boundary retired from the CLI can be brought back from the CLI and then
 * operated on again.
 */
const root = join(import.meta.dirname, '..', '..');
const cli = join(root, 'scripts', 'cli.mjs');

function run(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 });
}

function freshHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-cli-archive-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memoryRoot);
  const config = effectiveConfig({ home });
  const store = new Store({ memoryRoot, paths, config, pluginVersion: '8.6.29' });
  const scopes = resolveScopes({ sessionId: 'cli-archive-test', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool' };
  return {
    home,
    fields,
    write: (extra) => store.write({ ...fields, evidence: { quote: 'observed in a test' }, status: 'active', ...extra }).entry,
    close: () => store.close(),
    reopen: () => new Store({ memoryRoot, paths, config, pluginVersion: '8.6.29' }),
  };
}

test('archive/restore CLI: the loop closes — a boundary retired from the CLI is refused by boundary-op until restored, then relax works again; archive is idempotent and restore records the absence interval', (t) => {
  const env = freshHome(t);
  const b = env.write({
    class: 'boundary', title: 'cli archive restore boundary', body: 'Ask the operator before production writes; archive CLI fixture.',
    whenCondition: 'must not write production without operator approval', strength: 'hard',
  });
  env.close();

  const archived = run(['archive', b.id, '--home', env.home, '--reason', 'set aside for the CLI test', '--json']);
  assert.equal(archived.status, 0, archived.stderr);
  const archivedOut = JSON.parse(archived.stdout);
  assert.equal(archivedOut.action, 'archive');
  assert.equal(archivedOut.id, b.id);
  assert.equal(archivedOut.changed, true);
  assert.equal(archivedOut.entry.id, b.id);
  assert.equal(archivedOut.entry.class, 'boundary');
  assert.equal(archivedOut.entry.revision, 1);
  assert.equal(archivedOut.entry.archived, true);
  assert.equal(typeof archivedOut.entry.archivedAt, 'number');
  const firstArchivedAt = archivedOut.entry.archivedAt;

  let store = env.reopen();
  assert.equal(store.get(b.id).entry.archivedAt, firstArchivedAt);
  assert.equal(store.get(b.id).entry.revision, 1, 'archiving writes no revision');
  const refused = run(['boundary-op', 'relax', '--home', env.home, '--input', JSON.stringify({ id: b.id, strength: 'soft', reason: 'must be refused while archived' })]);
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /is archived; restore it before changing it with boundary algebra/);

  // A second archive is a no-op that keeps the original archived_at (the recorded gap is not shortened).
  const again = run(['archive', b.id, '--home', env.home, '--json']);
  assert.equal(again.status, 0, again.stderr);
  const againOut = JSON.parse(again.stdout);
  assert.equal(againOut.changed, false);
  assert.equal(againOut.entry.archivedAt, firstArchivedAt);

  const restored = run(['restore', b.id, '--home', env.home, '--reason', 'brought back from the CLI', '--json']);
  assert.equal(restored.status, 0, restored.stderr);
  const restoredOut = JSON.parse(restored.stdout);
  assert.equal(restoredOut.action, 'restore');
  assert.equal(restoredOut.id, b.id);
  assert.equal(restoredOut.changed, true);
  assert.equal(restoredOut.entry.archived, false);
  assert.equal(restoredOut.entry.archivedAt, null);
  assert.equal(restoredOut.entry.revision, 1, 'restoring writes no revision');

  store.close();
  store = env.reopen();
  const live = store.get(b.id).entry;
  assert.equal(live.archivedAt, null);
  assert.equal(live.revision, 1);
  const absence = store.db.prepare("SELECT kind, start_at, end_at FROM memory_absence WHERE id = ? AND kind = 'archived'").all(b.id);
  assert.equal(absence.length, 1, 'restore records the closed archived interval for as-of reads');
  assert.equal(absence[0].start_at, firstArchivedAt);
  assert.ok(absence[0].end_at > firstArchivedAt);
  store.close();

  // Restoring a live entry is refused with exit 1 and leaves it untouched.
  const restoreAgain = run(['restore', b.id, '--home', env.home, '--json']);
  assert.equal(restoreAgain.status, 1);
  const restoreAgainOut = JSON.parse(restoreAgain.stdout);
  assert.equal(restoreAgainOut.action, 'restore');
  assert.match(restoreAgainOut.error, /is not archived/);

  // The boundary algebra accepts the restored boundary again.
  const relaxed = run(['boundary-op', 'relax', '--home', env.home, '--input', JSON.stringify({ id: b.id, strength: 'soft', reason: 'active again' }), '--json']);
  assert.equal(relaxed.status, 0, relaxed.stderr);
  const relaxedOut = JSON.parse(relaxed.stdout);
  assert.equal(relaxedOut.entry.revision, 2);
  assert.equal(relaxedOut.entry.strength, 'soft');
});

test('archive/restore CLI: works for any entry class with human output; --reason is optional; the entry content and revision are untouched', (t) => {
  const env = freshHome(t);
  const ep = env.write({ class: 'episode', title: 'cli archive restore episode', body: 'A note that was set aside and brought back.', occurredAt: 1_700_000_000_000 });
  env.close();
  const archived = run(['archive', '--home', env.home, ep.id]); // id after the --home value must still be found
  assert.equal(archived.status, 0, archived.stderr);
  const lines = archived.stdout.trim().split('\n');
  assert.equal(lines.length, 2, archived.stdout);
  assert.equal(lines[0], `archive · ${ep.id} · episode · cli archive restore episode`);
  assert.match(lines[1], /^  revision 1 · archived_at \d+ · changed yes$/);
  const restored = run(['restore', ep.id, '--home', env.home, '--reason', 'done with the test']);
  assert.equal(restored.status, 0, restored.stderr);
  const restoredLines = restored.stdout.trim().split('\n');
  assert.equal(restoredLines[0], `restore · ${ep.id} · episode · cli archive restore episode`);
  assert.equal(restoredLines[1], '  revision 1 · archived_at none · changed yes');
  const store = env.reopen();
  const entry = store.get(ep.id).entry;
  assert.equal(entry.title, 'cli archive restore episode');
  assert.equal(entry.revision, 1);
  assert.equal(entry.archivedAt, null);
  assert.equal(entry.class, 'episode');
  store.close();
});

test('archive/restore CLI: help lists both commands; missing id is a usage error (exit 2); unknown id is an operation error (exit 1)', (t) => {
  const env = freshHome(t);
  env.close();
  const help = run(['help']);
  assert.equal(help.status, 0);
  assert.ok(help.stdout.includes('archive <id> [--reason'), help.stdout.slice(0, 200));
  assert.ok(help.stdout.includes('restore <id> [--reason'));
  const missingArchive = run(['archive', '--home', env.home]);
  assert.equal(missingArchive.status, 2);
  assert.match(missingArchive.stderr, /usage: dsh-loci archive <id> \[--reason '<text>'\] \[--json\]/);
  const missingRestore = run(['restore', '--json']);
  assert.equal(missingRestore.status, 2);
  assert.match(missingRestore.stderr, /usage: dsh-loci restore <id>/);
  const unknownArchive = run(['archive', 'm_does_not_exist', '--home', env.home, '--json']);
  assert.equal(unknownArchive.status, 1);
  const unknownOut = JSON.parse(unknownArchive.stdout);
  assert.equal(unknownOut.action, 'archive');
  assert.match(unknownOut.error, /memory not found/);
  const unknownRestore = run(['restore', 'm_does_not_exist', '--home', env.home]);
  assert.equal(unknownRestore.status, 1);
  assert.match(unknownRestore.stderr, /^restore failed: .*memory not found/);
});

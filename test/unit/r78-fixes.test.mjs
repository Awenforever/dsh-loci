import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 78 — fixes for the two LOW defects found by the independent review `reviewer-r78`:
 * F1: boolean `--allow` (and vestigial `--days`) had been listed as value-taking flags, so `dsh-loci --allow exempt …`
 *     skipped the command `exempt` and silently printed help instead of lifting the exemption.
 * F2: the forgotten-entry archive guard lived only in the CLI; Store.archive and POST /api/loci/archive still set
 *     archived_at on a soft-deleted entry (a latent state that surfaced when the deletion was restored). The guard now
 *     lives in Store.archive, the single door every caller uses.
 */
const repo = join(import.meta.dirname, '..', '..');
const cli = join(repo, 'scripts', 'cli.mjs');

function run(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 });
}

function openStore(home) {
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  return new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.35' });
}

function mount(store, config) {
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? { fetch: { register: ({ path, fetch }) => { routes.set(path, fetch); return () => routes.delete(path); } } }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: {}, config, log: undefined, updates: undefined, version: '8.6.35' });
  const call = async (route, url, init) => {
    const handler = routes.get(route);
    assert.ok(handler, `${route} must be mounted`);
    const response = await handler(new Request(`http://local${url}`, init));
    return { status: response.status, body: await response.json() };
  };
  return {
    get: (id) => call('/api/loci/item', `/api/loci/item?id=${encodeURIComponent(id)}`),
    post: (route, value) =>
      call(route, route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(value) }),
  };
}

test('the boolean --allow flag before the command still reaches exempt and lifts the exemption (no help fallback)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r78-allow-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  openStore(home).close();

  const add = run(['exempt', '--session', 'probe-allow-session', '--home', home]);
  assert.equal(add.status, 0, add.stderr);
  assert.match(add.stdout, /will never receive a memory section/);
  assert.ok(run(['exempt', '--home', home]).stdout.includes('probe-allow-session'));

  // Flag first, command second: the boolean --allow takes no value, so `exempt` must be recognized as the command.
  const lifted = run(['--allow', 'exempt', '--session', 'probe-allow-session', '--home', home]);
  assert.equal(lifted.status, 0, lifted.stderr);
  assert.ok(lifted.stdout.includes('probe-allow-session may be injected again'), `expected the exemption lifted, got: ${lifted.stdout}`);
  assert.equal(lifted.stdout.includes('dsh-loci <command> [options]'), false, 'must not fall back to help');
  assert.ok(run(['exempt', '--home', home]).stdout.includes('no session is exempt'), 'exemption list is empty afterwards');

  // Command-first order keeps working too.
  assert.equal(run(['exempt', '--session', 'second-session', '--home', home]).status, 0);
  const liftedAgain = run(['exempt', '--session', 'second-session', '--allow', '--home', home]);
  assert.equal(liftedAgain.status, 0, liftedAgain.stderr);
  assert.ok(liftedAgain.stdout.includes('second-session may be injected again'), liftedAgain.stdout);
});

test('Store.archive and POST /api/loci/archive refuse a soft-deleted entry; restoring the deletion leaves archivedAt null', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r78-guard-'));
  const store = openStore(home);
  t.after(() => {
    try {
      store.close();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  const scopes = resolveScopes({ sessionId: 'r78-guard', cwd: home });
  const b = store.write({ scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool', evidence: { quote: 'observed' }, status: 'active', strength: 'hard', title: 'r78 guard rule', body: 'r78 guard body', whenCondition: 'must keep r78 guard' }).entry;
  store.forget(b.id, { mode: 'soft', reason: 'r78 guard test' });
  const message = `${b.id} is deleted (forgotten); it cannot be archived`;

  // Direct store door.
  assert.throws(() => store.archive(b.id, true, { actor: 'panel', reason: 'probe' }), (error) => error.message === message);
  assert.equal(store.get(b.id).entry.status, 'deleted');
  assert.equal(store.get(b.id).entry.archivedAt, null);
  assert.equal(store.get(b.id).entry.revision, 1);

  // HTTP door: POST /api/loci/archive now refuses with 400 instead of returning an archived deleted entry.
  const api = mount(store, effectiveConfig({ home }));
  const archived = await api.post('/api/loci/archive', { id: b.id, archived: true, reason: 'probe via api' });
  assert.equal(archived.status, 400);
  assert.equal(archived.body.error, message);
  assert.equal(store.get(b.id).entry.archivedAt, null);
  assert.equal(store.get(b.id).entry.status, 'deleted');

  // Restoring the deletion afterwards cannot surface a latent archived_at.
  const restored = await api.post('/api/loci/delete', { id: b.id, mode: 'restore' });
  assert.equal(restored.status, 200);
  const item = await api.get(b.id);
  assert.equal(item.status, 200);
  assert.equal(item.body.entry.status, 'active');
  assert.equal(item.body.entry.archivedAt, null);

  // Archiving and unarchiving a live entry still works through the same store primitive and HTTP route.
  const liveArchive = await api.post('/api/loci/archive', { id: b.id, archived: true, reason: 'real archive' });
  assert.equal(liveArchive.status, 200);
  assert.notEqual(store.get(b.id).entry.archivedAt, null);
  const liveRestore = await api.post('/api/loci/archive', { id: b.id, archived: false, reason: 'real restore' });
  assert.equal(liveRestore.status, 200);
  assert.equal(store.get(b.id).entry.archivedAt, null);

  // CLI report for the forgotten entry keeps the same message and action field.
  store.forget(b.id, { mode: 'soft', reason: 'r78 guard test again' });
  const cliResult = run(['archive', b.id, '--home', home, '--json']);
  assert.equal(cliResult.status, 1, cliResult.stdout + cliResult.stderr);
  const out = JSON.parse(cliResult.stdout);
  assert.equal(out.action, 'archive');
  assert.equal(out.error, message);
  assert.equal(store.get(b.id).entry.archivedAt, null);
});

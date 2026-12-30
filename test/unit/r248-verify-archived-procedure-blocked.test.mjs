import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestStore } from '../helpers.mjs';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { approvalTokenFor, planVerifyRun, VERIFY_ALLOWLIST } from '../../src/host/verify-cmd-policy.js';
import { executeApprovedVerifyCmd } from '../../src/host/verify-cmd-run.js';

/**
 * Round 248 (8.6.195) — an archived procedure is set aside: verifyCmd must neither list it in the static preview nor
 * let verify-run execute it.
 *
 * Observed on the 8.6.194 source: both preview queries filtered only `status='active' AND valid_to IS NULL`, but
 * archiving keeps status active and valid_to null, so an archived procedure still appeared in `/api/loci/verify-preview`
 * and `dsh-loci verify-preview`. `dsh-loci verify-run` also checked only class/status: an archived allowlisted id with
 * its matching approval token reached the host gate instead of being refused as an inactive procedure, and the pure
 * policy/executor (`planVerifyRun` / `executeApprovedVerifyCmd`) did not inspect archivedAt/deletedAt/status at all.
 */

const CLI = join(import.meta.dirname, '..', '..', 'scripts', 'cli.mjs');
const allowlisted = VERIFY_ALLOWLIST[3];

const procedureFields = (scopes, extra = {}) => ({
  scope: 'workspace',
  scopeKey: scopes.workspace,
  scopeLabel: scopes.labels.workspace,
  trustSource: 'tool',
  status: 'active',
  class: 'procedure',
  title: 'r248 verify procedure',
  body: 'r248 procedure body',
  goal: 'r248 verify goal',
  whenCondition: 'when r248 checks run',
  steps: ['first step', 'second step'],
  outcomeKey: 'r248 outcome',
  verifyCmd: 'node --check r248-file.js',
  evidence: 'observed r248 verify',
  ...extra,
});

function mount(store) {
  const routes = new Map();
  const ctx = {
    get: (name) =>
      name === 'connection'
        ? {
            fetch: {
              register: ({ path, fetch }) => {
                routes.set(path, fetch);
                return () => routes.delete(path);
              },
            },
          }
        : undefined,
  };
  registerApiRoutes(ctx, { store, paths: {}, config: effectiveConfig({}), log: undefined, updates: undefined, version: '2.5.0' });
  return async (path) => {
    const handler = routes.get(path.split('?')[0]);
    assert.ok(handler, `${path} must be mounted`);
    const response = await handler(new Request(`http://local${path}`));
    return { status: response.status, body: await response.json() };
  };
}

function runCli(args, home) {
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
    encoding: 'utf8',
    env: { ...process.env, DSH_HOME: home },
    timeout: 60_000,
  });
  return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

test('the API preview and CLI preview omit archived procedures while keeping active ones', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const active = store.write(procedureFields(scopes, { id: 'm_r248activepreview0000001', title: 'r248 visible procedure' })).entry;
  const archived = store.write(procedureFields(scopes, { id: 'm_r248archivedpreview00001', title: 'r248 archived procedure' })).entry;
  store.archive(archived.id, true, { actor: 'panel', reason: 'r248 fixture archive' });
  const get = mount(store);
  const api = await get('/api/loci/verify-preview');
  assert.equal(api.status, 200);
  const apiIds = api.body.preview.items.map((item) => item.id);
  assert.ok(apiIds.includes(active.id), 'active procedure stays in the API preview');
  assert.equal(apiIds.includes(archived.id), false, 'archived procedure must not appear in the API preview');
  store.close();

  const cli = runCli(['verify-preview', '--json'], home);
  assert.equal(cli.status, 0, cli.stderr);
  const cliIds = JSON.parse(cli.stdout).items.map((item) => item.id);
  assert.ok(cliIds.includes(active.id), 'active procedure stays in the CLI preview');
  assert.equal(cliIds.includes(archived.id), false, 'archived procedure must not appear in the CLI preview');
});

test('the policy and executor refuse an archived procedure even with an allowlisted id and matching token', () => {
  const command = 'node --check r248-archived.js';
  const archived = { id: allowlisted, title: 'r248 archived allowlisted', verifyCmd: command, archivedAt: 1_700_000_000_000 };
  const token = approvalTokenFor(command);
  const plan = planVerifyRun(archived, { approvedToken: token });
  assert.equal(plan.status, 'blocked_by_policy');
  assert.equal(plan.executed, false);
  assert.match(plan.reason, /archived/i);

  let calls = 0;
  const result = executeApprovedVerifyCmd(
    { procedure: archived, approvedToken: token },
    { host: 'VALENTINES', runner: () => { calls += 1; return { status: 0, stdout: '', stderr: '' }; } },
  );
  assert.equal(calls, 0, 'runner must never run for an archived procedure');
  assert.equal(result.status, 'blocked_by_policy');
  assert.equal(result.executed, false);
  assert.match(result.reason, /archived/i);

  const deleted = { ...archived, archivedAt: null, deletedAt: 1_700_000_000_000 };
  assert.equal(planVerifyRun(deleted, { approvedToken: token }).status, 'blocked_by_policy');
  const inactive = { ...archived, archivedAt: null, status: 'superseded' };
  assert.equal(planVerifyRun(inactive, { approvedToken: token }).status, 'blocked_by_policy');
  const active = { id: allowlisted, title: 'r248 active allowlisted', verifyCmd: command };
  assert.equal(planVerifyRun(active, { approvedToken: token }).status, 'ready_for_executor');
});

test('CLI verify-run refuses an archived allowlisted procedure before the host gate', () => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r248-verify-run-'));
  try {
    const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
    const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.195' });
    const scopes = resolveScopes({ sessionId: 'r248-verify-run', cwd: home });
    const command = 'node --check r248-cli-archived.js';
    const written = store.write(procedureFields(scopes, { id: allowlisted, verifyCmd: command })).entry;
    store.archive(written.id, true, { actor: 'panel', reason: 'r248 fixture archive' });
    store.close();

    const r = runCli(['verify-run', '--id', allowlisted, '--approve', approvalTokenFor(command), '--json'], home);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.status, 'blocked_by_policy');
    assert.equal(result.executed, false);
    assert.match(result.reason, /not an active procedure/i);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { registerApiRoutes } from '../../src/host/api/routes.js';
import { openTestStore } from '../helpers.mjs';
import {
  PANEL_DOCK_SPEC,
  PANEL_DOCK_VERSION,
  compareVersions,
  needsInstall,
  panelDockModulesDir,
  readInstalledVersion,
} from '../../src/host/panel-dock.js';

/**
 * Companion discovery: the fallback card offers to install dsh-panel-dock. Two things
 * must hold at the host boundary: nothing installs unless the dialog's button called
 * this route, and a newer installed copy is never replaced by the pin.
 */

test('version helpers: ordering, never-downgrade, unreadable means install', () => {
  assert.equal(compareVersions('1.0.62', '1.0.62'), 0);
  assert.equal(compareVersions('1.0.9', '1.0.62'), -1);
  assert.equal(compareVersions('v1.10.0', '1.9.99'), 1);
  assert.equal(compareVersions('garbage', '1.0.62'), null);

  assert.equal(needsInstall(null), true);
  assert.equal(needsInstall('1.0.61'), true);
  assert.equal(needsInstall('1.0.62'), false);
  assert.equal(needsInstall('1.0.70'), false, 'a newer copy must be kept');
  assert.equal(needsInstall('not-a-version'), true, 'an unreadable version is repaired');
});

test('installed version is read from the profile modules directory, or null', (t) => {
  const modules = mkdtempSync(join(tmpdir(), 'loci-dock-mod-'));
  t.after(() => rmSync(modules, { recursive: true, force: true }));
  assert.equal(readInstalledVersion(modules), null, 'absent means null');
  assert.equal(readInstalledVersion(undefined), null);
  const dir = join(modules, 'dsh-panel-dock');
  mkdirSync(dir);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'dsh-panel-dock', version: '1.0.62' }), 'utf8');
  assert.equal(readInstalledVersion(modules), '1.0.62');

  assert.equal(panelDockModulesDir({ DSH_PROFILE_DIR: 'C:/profiles/desktop' }).endsWith(join('profiles', 'desktop', 'node_modules')), true);
  assert.equal(panelDockModulesDir({}), undefined, 'no env and no node_modules parent -> undefined');
});

/** Mount the routes with an optional fake plugin manager and a profile modules dir. */
async function mount(t, { pluginManager, profileDir } = {}) {
  const { store } = await openTestStore(t);
  const routes = new Map();
  const ctx = {
    get: (name) => {
      if (name === 'connection') {
        return {
          fetch: {
            register: ({ path, fetch }) => {
              routes.set(path, fetch);
              return () => routes.delete(path);
            },
          },
        };
      }
      if (name === 'pluginManager') return pluginManager;
      return undefined;
    },
  };
  registerApiRoutes(ctx, { store, paths: {}, config: effectiveConfig({}), log: undefined, version: '8.1.3' });

  const previous = process.env.DSH_PROFILE_DIR;
  if (profileDir !== undefined) process.env.DSH_PROFILE_DIR = profileDir;
  else delete process.env.DSH_PROFILE_DIR;
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_PROFILE_DIR;
    else process.env.DSH_PROFILE_DIR = previous;
  });

  const call = async (body = '{}', contentType = 'application/json') => {
    const handler = routes.get('/api/loci/install-panel-dock');
    assert.ok(handler, 'the route must be mounted');
    const request = new Request('http://local/api/loci/install-panel-dock', {
      method: 'POST',
      headers: { 'content-type': contentType, 'content-length': String(Buffer.byteLength(body, 'utf8')) },
      body,
    });
    const response = await handler(request);
    return { status: response.status, body: await response.json() };
  };
  return { call };
}

/** A fresh profile directory whose modules dir has dsh-panel-dock at the given version. */
function profileWith(t, version) {
  const dir = mkdtempSync(join(tmpdir(), 'loci-profile-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  if (version !== undefined) {
    const mod = join(dir, 'node_modules', 'dsh-panel-dock');
    mkdirSync(mod, { recursive: true });
    writeFileSync(join(mod, 'package.json'), JSON.stringify({ name: 'dsh-panel-dock', version }), 'utf8');
  }
  return dir;
}

test('without a plugin manager the route answers 409 with the manual path, and installs nothing', async (t) => {
  const { call } = await mount(t, { profileDir: profileWith(t, undefined) });
  const response = await call();
  assert.equal(response.status, 409);
  assert.equal(response.body.code, 'PANEL_DOCK_INSTALL_UNAVAILABLE');
  assert.match(response.body.message, /Settings → Plugins → Install bundle → dsh-panel-dock/);
  assert.equal(response.body.spec, PANEL_DOCK_SPEC);
});

test('the route installs the pinned release with saveExact and enables it', async (t) => {
  const calls = [];
  const pluginManager = {
    installBundle: async (spec, options) => {
      calls.push({ spec, options });
      return { ok: true, application: 'applied' };
    },
  };
  const { call } = await mount(t, { pluginManager, profileDir: profileWith(t, undefined) });
  const response = await call();
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.targetVersion, PANEL_DOCK_VERSION);
  assert.equal(response.body.application, 'applied');
  assert.deepEqual(calls, [{ spec: PANEL_DOCK_SPEC, options: { enabled: true, saveExact: true } }]);
});

test('a newer installed copy is never downgraded: the route reports up-to-date and does not install', async (t) => {
  let called = 0;
  const pluginManager = { installBundle: async () => { called += 1; return { ok: true, application: 'applied' }; } };
  const { call } = await mount(t, { pluginManager, profileDir: profileWith(t, '9.9.9') });
  const response = await call();
  assert.equal(response.status, 200);
  assert.equal(response.body.application, 'up-to-date');
  assert.equal(response.body.installedVersion, '9.9.9');
  assert.equal(called, 0);
});

test('the same version already installed is up-to-date', async (t) => {
  let called = 0;
  const pluginManager = { installBundle: async () => { called += 1; return { ok: true }; } };
  const { call } = await mount(t, { pluginManager, profileDir: profileWith(t, PANEL_DOCK_VERSION) });
  const response = await call();
  assert.equal(response.body.application, 'up-to-date');
  assert.equal(called, 0);
});

test('an install failure is reported, not swallowed', async (t) => {
  const pluginManager = { installBundle: async () => ({ ok: false, application: 'failed', error: { message: 'network down' } }) };
  const { call } = await mount(t, { pluginManager, profileDir: profileWith(t, undefined) });
  const response = await call();
  assert.equal(response.status, 502);
  assert.equal(response.body.ok, false);
  assert.equal(response.body.message, 'network down');

  const throwing = { installBundle: async () => { throw new Error('boom'); } };
  const second = await mount(t, { pluginManager: throwing, profileDir: profileWith(t, undefined) });
  const thrown = await second.call();
  assert.equal(thrown.status, 502);
  assert.equal(thrown.body.code, 'PANEL_DOCK_INSTALL_FAILED');
  assert.equal(thrown.body.message, 'boom');
});

test('a non-JSON body is refused before any install logic runs', async (t) => {
  let called = 0;
  const pluginManager = { installBundle: async () => { called += 1; return { ok: true }; } };
  const { call } = await mount(t, { pluginManager, profileDir: profileWith(t, undefined) });
  const response = await call('{}', 'text/plain');
  assert.equal(response.status, 415);
  assert.equal(called, 0);
});

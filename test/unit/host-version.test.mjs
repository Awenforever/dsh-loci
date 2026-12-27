import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { detectHostVersion, hostLineOf } from '../../src/host/host-version.js';

/**
 * The desktop leg of host detection.
 *
 * The packaged Desktop runs this plugin inside Electron, where `DSH_INSTALL_DIR`
 * is not set and `require.resolve('@deepseek-ai/dsh/package.json')` cannot see the
 * host package from a profile directory. Before the `resourcesPath` fallback the
 * desktop reported "host: not recorded yet" forever while the plugin was working
 * (measured 2026-12-14 on DSH 0.3.0-rc.1), which made `doctor` unable to say which
 * host it met.
 */

/** Build a fake Electron-style resources tree and return its root. */
function fakeResources(t, version) {
  const root = mkdtempSync(join(tmpdir(), 'loci-resources-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dsh = join(root, 'app.asar', 'dsh');
  mkdirSync(dsh, { recursive: true });
  writeFileSync(join(dsh, 'package.json'), JSON.stringify({ name: '@deepseek-ai/dsh', version }), 'utf8');
  return root;
}

test('the desktop resources layout is read when DSH_INSTALL_DIR is absent', (t) => {
  const resources = fakeResources(t, '0.3.0-rc.1');
  const found = detectHostVersion(import.meta.url, {
    DSH_RESOURCES_PATH: resources,
    // A path that cannot exist: the resolution fallbacks must not be what answers.
    DSH_INSTALL_DIR: join(resources, 'nope'),
  });
  assert.equal(found?.version, '0.3.0-rc.1');
  assert.match(found?.path ?? '', /app\.asar[\\/]dsh[\\/]package\.json$/);
});

test('DSH_INSTALL_DIR still wins when both are present', (t) => {
  const install = mkdtempSync(join(tmpdir(), 'loci-install-'));
  t.after(() => rmSync(install, { recursive: true, force: true }));
  writeFileSync(join(install, 'package.json'), JSON.stringify({ version: '0.2.2-rc.5' }), 'utf8');
  const resources = fakeResources(t, '0.3.0-rc.1');
  const found = detectHostVersion(import.meta.url, { DSH_INSTALL_DIR: install, DSH_RESOURCES_PATH: resources });
  assert.equal(found?.version, '0.2.2-rc.5');
});

test('an unreadable resources tree changes nothing', () => {
  const found = detectHostVersion(import.meta.url, { DSH_INSTALL_DIR: '', DSH_RESOURCES_PATH: join(tmpdir(), 'does-not-exist-loci') });
  // Either a real host resolves from this checkout's own tree, or nothing does —
  // what must not happen is a throw or a bogus version.
  assert.ok(found === undefined || /^\d+\.\d+\.\d+/.test(found.version));
});

test('the supported-line check follows engines.dsh instead of a literal', () => {
  assert.equal(hostLineOf('0.3.0-rc.1'), 'same-line');
  assert.equal(hostLineOf('0.2.2-rc.5'), 'same-line');
  assert.equal(hostLineOf('0.4.0-rc.1'), 'same-line', '0.4 line is admitted by engines.dsh since 8.6.156');
  assert.equal(hostLineOf('0.5.0-rc.1'), 'other-line');
  assert.equal(hostLineOf('garbage'), 'unknown');
});

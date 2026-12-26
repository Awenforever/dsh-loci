import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareSemver } from '../../src/host/semver.js';
import { compareVersions as updateCompare, UpdateChecker } from '../../src/host/update.js';
import { compareVersions as dockCompare, needsInstall, PANEL_DOCK_VERSION } from '../../src/host/panel-dock.js';

/**
 * Round 178 (8.6.128) — one semver ordering shared by the update hint, doctor host-range check and the
 * companion pin.
 *
 * Observed on the 8.6.127 source (probe-semver-r178.mjs, pure functions):
 *   update.compareVersions('1.0.0-rc.10','1.0.0-rc.2') -> +1 (claimed rc.2 is newer than rc.10);
 *   ('1.0.0-rc.2','1.0.0-rc.10') -> -1; ('1.0.0-beta.11','1.0.0-beta.2') -> +1;
 *   ('1.0.0-2','1.0.0-10a') -> -1 (text order, though numeric ranks below alphanumeric);
 *   ('1.0.0-rc.1+build.9','1.0.0-rc.1') -> -1 (build metadata not stripped);
 *   ('v2.0.0','1.9.9') -> +1 and ('v1.2.3','1.2.3') -> +1 (v prefix parsed as 0);
 *   panel-dock.compareVersions('1.0.62-rc.1','1.0.62') -> 0 and needsInstall('1.0.62-rc.1') -> false.
 * Now compareSemver implements SemVer 2.0.0 §11 precedence; update.compareVersions keeps its sign
 * (positive = b newer, unparseable = 0) and panel-dock.compareVersions keeps -1/0/1/null.
 */
const chain = ['1.0.0-alpha', '1.0.0-alpha.1', '1.0.0-alpha.beta', '1.0.0-beta', '1.0.0-beta.2', '1.0.0-beta.11', '1.0.0-rc.1', '1.0.0'];

test('compareSemver: the SemVer §11 prerelease chain is strictly increasing and antisymmetric', () => {
  for (let i = 0; i < chain.length; i += 1) {
    assert.equal(compareSemver(chain[i], chain[i]), 0, `${chain[i]} equals itself`);
    for (let j = i + 1; j < chain.length; j += 1) {
      assert.equal(compareSemver(chain[i], chain[j]), -1, `${chain[i]} < ${chain[j]}`);
      assert.equal(compareSemver(chain[j], chain[i]), 1, `${chain[j]} > ${chain[i]}`);
    }
  }
});

test('compareSemver: numeric prerelease identifiers compare numerically; numeric ranks below alphanumeric; longer prefix lists rank higher', () => {
  assert.equal(compareSemver('1.0.0-rc.2', '1.0.0-rc.10'), -1);
  assert.equal(compareSemver('1.0.0-rc.10', '1.0.0-rc.2'), 1);
  assert.equal(compareSemver('1.0.0-beta.2', '1.0.0-beta.11'), -1);
  assert.equal(compareSemver('1.0.0-2', '1.0.0-10'), -1);
  assert.equal(compareSemver('1.0.0-99999999999999999999', '1.0.0-100000000000000000000'), -1, 'arbitrary-size numeric identifiers');
  assert.equal(compareSemver('1.0.0-2', '1.0.0-10a'), -1, 'numeric < alphanumeric even though "2" > "10a" as text');
  assert.equal(compareSemver('1.0.0-10a', '1.0.0-2'), 1);
  assert.equal(compareSemver('1.0.0-alpha', '1.0.0-alpha.1'), -1);
  assert.equal(compareSemver('1.0.0-rc.1', '1.0.0-rc.1.1'), -1);
  assert.equal(compareSemver('1.0.0-rc.1.1', '1.0.0-rc.1'), 1);
  assert.equal(compareSemver('1.0.0-alpha-1', '1.0.0-alpha-2'), -1, 'alphanumeric identifiers compare in ASCII order');
  assert.equal(compareSemver('1.0.0-01', '1.0.0-1'), 0, 'leading-zero numeric identifiers are numerically equal');
});

test('compareSemver: build metadata never affects precedence; a v prefix and surrounding whitespace are accepted; core numbers compare numerically', () => {
  assert.equal(compareSemver('1.0.0+build.1', '1.0.0'), 0);
  assert.equal(compareSemver('1.0.0-rc.1+build.9', '1.0.0-rc.1'), 0);
  assert.equal(compareSemver('1.0.0-rc.1+build.9', '1.0.0-rc.1+build.1'), 0);
  assert.equal(compareSemver('1.0.0-rc.10+b', '1.0.0-rc.2+a'), 1);
  assert.equal(compareSemver('1.0.0-rc.1+b', '1.0.0-rc.2+a'), -1);
  assert.equal(compareSemver('v1.2.3', '1.2.3'), 0);
  assert.equal(compareSemver('  v1.2.3  ', '1.2.3'), 0);
  assert.equal(compareSemver('v2.0.0', '1.9.9'), 1);
  assert.equal(compareSemver('v1.2.3', '1.3.0'), -1);
  assert.equal(compareSemver('1.10.0', '1.9.99'), 1, 'minor 10 > 9');
  assert.equal(compareSemver('1.0.0', '0.99.99'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0-rc.999'), 1, 'release > any prerelease of the same core');
});

test('compareSemver: unparseable inputs return null rather than a made-up order', () => {
  for (const bad of ['garbage', '', '   ', '1.0', '1.0.0.0', '1.0.0-', '1.0.0-rc..1', '1.0.0+', null, undefined, 123, {}, []]) {
    assert.equal(compareSemver(bad, '1.0.0'), null, `left=${JSON.stringify(bad)} → null`);
    assert.equal(compareSemver('1.0.0', bad), null, `right=${JSON.stringify(bad)} → null`);
  }
});

test('update.compareVersions: positive when b is newer (the update-hint / doctor convention); fixed prerelease / v-prefix / build-metadata cases; unparseable compares equal', () => {
  assert.ok(updateCompare('1.0.0', '1.0.1') > 0);
  assert.ok(updateCompare('1.0.1', '1.0.0') < 0);
  assert.equal(updateCompare('1.0.0', '1.0.0'), 0);
  assert.ok(updateCompare('1.0.0-rc.1', '1.0.0') > 0, 'release is newer than its prerelease');
  assert.ok(updateCompare('1.0.0', '1.0.0-rc.2') < 0, 'prerelease is older than the release');
  assert.ok(updateCompare('1.0.0-rc.2', '1.0.0-rc.10') > 0, 'rc.10 is newer than rc.2');
  assert.ok(updateCompare('1.0.0-rc.10', '1.0.0-rc.2') < 0, 'rc.2 is not newer than rc.10');
  assert.ok(updateCompare('1.0.0-beta.2', '1.0.0-beta.11') > 0);
  assert.ok(updateCompare('1.0.0-beta.11', '1.0.0-beta.2') < 0);
  assert.ok(updateCompare('1.0.0-2', '1.0.0-10a') > 0, 'numeric identifier ranks below alphanumeric');
  assert.ok(updateCompare('1.0.0-rc.1', '1.0.0-rc.1.1') > 0);
  assert.equal(updateCompare('1.0.0-rc.1+build.9', '1.0.0-rc.1'), 0, 'build metadata ignored');
  assert.equal(updateCompare('1.0.0+build.1', '1.0.0'), 0);
  assert.equal(updateCompare('v1.2.3', '1.2.3'), 0, 'v prefix accepted');
  assert.ok(updateCompare('v2.0.0', '1.9.9') < 0, 'v2.0.0 is newer than 1.9.9 → b older → negative');
  assert.ok(updateCompare('v1.2.3', '1.3.0') > 0);
  assert.ok(updateCompare('1.0.0-rc.1', '1.0.0-rc.2') > 0);
  for (const bad of ['garbage', '', '1.0', null, undefined]) assert.equal(updateCompare(bad, '1.0.0'), 0, `${JSON.stringify(bad)} → no update claim`);
  assert.equal(updateCompare('1.0.0', 'garbage'), 0);
});

test('panel-dock.compareVersions / needsInstall share the ordering: an older prerelease is replaced by the final pin, a newer copy never downgraded', () => {
  assert.equal(dockCompare('1.0.62-rc.1', '1.0.62'), -1, 'prerelease is older than its final release');
  assert.equal(dockCompare('1.0.62-rc.10', '1.0.62-rc.2'), 1);
  assert.equal(dockCompare('1.0.62+build', '1.0.62'), 0);
  assert.equal(dockCompare('1.0.0-rc.1', '1.0.0-rc.1+build'), 0);
  assert.equal(dockCompare('v1.10.0', '1.9.99'), 1);
  assert.equal(dockCompare('garbage', '1.0.62'), null);
  assert.equal(dockCompare('1.0.62-rc.1', '1.0.62-rc.1'), 0);
  assert.equal(needsInstall('1.0.62-rc.1'), true, 'an older prerelease must be replaced by the pinned final release');
  assert.equal(needsInstall('1.0.62'), false);
  assert.equal(needsInstall('1.0.61'), true);
  assert.equal(needsInstall('1.0.63'), false);
  assert.equal(needsInstall('v1.0.62'), false);
  assert.equal(needsInstall('1.0.62+build'), false);
  assert.equal(needsInstall('garbage'), true);
  assert.equal(needsInstall(''), true);
  assert.equal(needsInstall(null), true);
  assert.equal(needsInstall('1.0.62-rc.10', '1.0.62-rc.2'), false, 'installed rc.10 is newer than target rc.2 → keep');
  assert.equal(needsInstall('1.0.62-rc.2', '1.0.62-rc.10'), true, 'installed rc.2 is older than target rc.10 → install');
  assert.equal(PANEL_DOCK_VERSION, '1.0.62');
});

test('update-checker status still uses the shared comparison (prerelease latest is newer only when semver says so)', async () => {
  const mk = (latest) => new UpdateChecker({
    currentVersion: '1.0.0-rc.2',
    fetchImpl: async () => ({ ok: true, json: async () => ({ version: latest }) }),
  });
  const newer = await mk('1.0.0-rc.10').check();
  assert.equal(newer.updateAvailable, true, 'rc.10 is newer than installed rc.2');
  assert.equal(newer.latestVersion, '1.0.0-rc.10');
  const older = await mk('1.0.0-rc.1').check();
  assert.equal(older.updateAvailable, false, 'rc.1 is older than installed rc.2');
  const same = await mk('1.0.0-rc.2+build.7').check();
  assert.equal(same.updateAvailable, false, 'build metadata alone is not an update');
  const final = await mk('1.0.0').check();
  assert.equal(final.updateAvailable, true, 'the final release is newer than its prerelease');
});

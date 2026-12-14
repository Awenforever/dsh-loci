import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { VERSION } from '../../src/host/index.js';

/**
 * The plugin version is read from the shipped manifest. It used to be a literal
 * beside `package.json`, and the two drifted exactly once: the manifest said
 * 8.1.0 while the constant still said 8.0.0, so the card badge and every
 * `plugin_version` row described a build that was not installed.
 */
test('the host version equals the shipped manifest version', () => {
  const manifest = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(VERSION, manifest.version);
  assert.match(VERSION, /^\d+\.\d+\.\d+$/);
});

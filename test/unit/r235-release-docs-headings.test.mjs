import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * Round 235 (8.6.184) — release-document consistency guard.
 *
 * Why this exists: release commit 97c426a (8.6.183) shipped package.json 8.6.183, README/ARCHITECTURE
 * 8.6.183 and a CHANGELOG that contained a second [8.6.182] section instead of an [8.6.183] entry. The
 * release-docs applicator had replaced version numbers but still read ch-882.md. Nothing in the test
 * suite checked that the current package version had exactly one CHANGELOG heading. These checks make
 * that class of mistake fail the normal `npm test` gate before a release commit is made.
 */

const repo = (path) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const read = (path) => readFileSync(repo(path), 'utf8').replace(/\r\n/g, '\n');

test('release docs name the package version once and keep CHANGELOG version headings unique', () => {
  const pkg = JSON.parse(read('package.json'));
  const version = pkg.version;
  assert.match(version, /^\d+\.\d+\.\d+$/, `package version should be plain x.y.z, got ${version}`);

  const changelog = read('CHANGELOG.md');
  const headings = [...changelog.matchAll(/^## \[([^\]]+)\] — (\d{4}-\d{2}-\d{2})$/gm)];
  assert.ok(headings.length > 0, 'CHANGELOG should have version headings');
  const seen = new Set();
  const duplicates = [];
  for (const [, v] of headings) {
    if (seen.has(v)) duplicates.push(v);
    seen.add(v);
  }
  assert.deepEqual(duplicates, [], 'CHANGELOG version headings must be unique');
  assert.equal(headings.filter(([, v]) => v === version).length, 1, `CHANGELOG must contain exactly one heading for [${version}]`);

  const readme = read('README.md');
  assert.ok(readme.includes(`| Version | **${version}**, schema v23 |`), 'README.md version row must match package.json');
  assert.ok(readme.includes(`tag \`v${version}\``), 'README.md tag must match package.json');
  assert.ok(readme.includes(`dsh-loci-${version}.tgz`), 'README.md install tgz must match package.json');
  const readmeZh = read('README.zh.md');
  assert.ok(readmeZh.includes(`| 版本 | **${version}**，schema v23 |`), 'README.zh.md version row must match package.json');
  assert.ok(readmeZh.includes(`tag \`v${version}\``), 'README.zh.md tag must match package.json');
  assert.ok(readmeZh.includes(`dsh-loci-${version}.tgz`), 'README.zh.md install tgz must match package.json');

  const architecture = read('docs/ARCHITECTURE.md');
  assert.ok(architecture.startsWith(`# dsh-loci 架构（${version} · schema v23）\n`), 'ARCHITECTURE title must match package.json');
  const status = architecture.split('\n').find((line) => line.startsWith('| 版本 / 分发 | ')) ?? '';
  assert.ok(status.startsWith(`| 版本 / 分发 | **${version}**`), 'ARCHITECTURE status row must start with the current version');
  const firstAppendix = architecture.indexOf('\n### 附录 Z.');
  assert.ok(firstAppendix > 0, 'ARCHITECTURE appendix boundary not found');
  const top = architecture.slice(0, firstAppendix);
  assert.equal((top.match(new RegExp(`dsh-loci-${version.replace(/\./g, '\\.')}\\.tgz`, 'g')) ?? []).length, 2, 'top ARCHITECTURE region should reference the current tgz exactly twice');
});

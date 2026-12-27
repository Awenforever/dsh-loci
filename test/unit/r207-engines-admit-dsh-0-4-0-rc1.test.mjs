import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { hostLineOf } from '../../src/host/host-version.js';

/**
 * Round 206 (8.6.156) — the DSH 0.4.0-rc.1 compatibility gate: `engines.dsh` admits the 0.4 line and the release
 * matrix records what was actually verified on it.
 *
 * Background: DSH 0.4.0-rc.1 (published 2026-12-26, feed/npm next/GitHub) was refused by `dsh-loci@8.6.155`
 * because `engines.dsh` ended at `<0.4.0-0` (the 0.4 line had never been tested). The 0.4 changes that could touch a
 * plugin — Cordis service-key separator `.` → `:` with legacy keys still supported, `ctx.on()/once()` options only as
 * an EventOptions object (the listener stays the second positional argument; dsh-loci's calls pass no third argument),
 * PTC `scoped-repl`, removed workflow/Ralph tools, agent/session refactors — do not touch the API surface dsh-loci
 * uses: compat-probe against the @deepseek-ai/dsh@0.4.0-rc.1 npm package reports 9/9 checks passed, and the real
 * host check is the valentines run (docs/COMPATIBILITY.md §0.4.0-rc.1, ARCHITECTURE Z.200). This test pins the
 * manifest promise itself so the gate cannot silently fall behind the verified line again.
 *
 * semver comparison below is local and prerelease-aware (the repo deliberately has no semver dependency):
 * numeric identifiers compare numerically, a version with a prerelease sorts before the same version without one,
 * and with includePrerelease a `<X.Y.Z-0` upper bound excludes every prerelease of that version.
 */
function parse(v) {
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v);
  if (!m) throw new Error('bad version ' + v);
  return { nums: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] === undefined ? [] : m[4].split('.') };
}
function compare(a, b) {
  const x = parse(a); const y = parse(b);
  for (let i = 0; i < 3; i += 1) if (x.nums[i] !== y.nums[i]) return x.nums[i] < y.nums[i] ? -1 : 1;
  if (x.pre.length === 0 && y.pre.length === 0) return 0;
  if (x.pre.length === 0) return 1;
  if (y.pre.length === 0) return -1;
  for (let i = 0; i < Math.max(x.pre.length, y.pre.length); i += 1) {
    if (i >= x.pre.length) return -1;
    if (i >= y.pre.length) return 1;
    const p = x.pre[i]; const q = y.pre[i];
    if (p === q) continue;
    const pn = /^\d+$/.test(p); const qn = /^\d+$/.test(q);
    if (pn && qn) return Number(p) < Number(q) ? -1 : 1;
    if (pn !== qn) return pn ? -1 : 1;
    return p < q ? -1 : 1;
  }
  return 0;
}
/** `>=L <U` with prereleases admitted (the installer's includePrerelease reading of engines.dsh). */
function admits(range, version) {
  const m = /^>=(\S+)\s+<(\S+)$/.exec(range.trim());
  if (!m) throw new Error('range shape not expected: ' + range);
  return compare(version, m[1]) >= 0 && compare(version, m[2]) < 0;
}

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const manifest = JSON.parse(readFileSync(ROOT + 'package.json', 'utf8'));

test('engines.dsh admits the 0.4.0-rc.1 line (and earlier verified lines) and stops before 0.5', () => {
  const range = manifest.engines?.dsh;
  assert.equal(typeof range, 'string');
  for (const version of ['0.2.2-rc.1', '0.2.2-rc.5', '0.3.0-rc.1', '0.3.0-rc.5', '0.4.0-alpha.3', '0.4.0-rc.1']) {
    assert.equal(admits(range, version), true, `${version} must be admitted by ${range}`);
  }
  for (const version of ['0.5.0-0', '0.5.0-rc.1', '0.5.0', '0.6.0', '1.0.0']) {
    assert.equal(admits(range, version), false, `${version} must be outside ${range}`);
  }
  assert.equal(compare('0.4.0-rc.1', '0.4.0-0'), 1, 'sanity: 0.4.0-rc.1 sorts above 0.4.0-0 (excluded by <0.4.0-0)');
  assert.equal(admits('>=0.2.2-rc.1 <0.4.0-0', '0.4.0-rc.1'), false, 'sanity: the 8.6.155 range really was a BLOCK');
});

test('release matrix records 0.4.0-rc.1 as verified with a compatibility-doc anchor, and doctor classifies the 0.4 line as same-line', () => {
  const rows = manifest.dshReleases ?? [];
  const row = rows.find((r) => r.dsh === '0.4.0-rc.1');
  assert.ok(row, 'dshReleases must list 0.4.0-rc.1');
  assert.equal(row.status, 'verified');
  assert.equal(row.evidence, 'docs/COMPATIBILITY.md#040-rc1');
  assert.match(row.node, /24\.22\.3/);
  assert.equal(rows.some((r) => r.dsh === '0.2.2-rc.1' && r.status === 'verified'), true, 'older verified row kept');
  const compat = readFileSync(ROOT + 'docs/COMPATIBILITY.md', 'utf8');
  assert.ok(compat.includes('## 0.4.0-rc.1'), 'compatibility doc carries the 0.4.0-rc.1 section');
  assert.ok(compat.includes('Z.200'), 'compatibility doc points at the release evidence appendix');
  assert.equal(hostLineOf('0.4.0-rc.1'), 'same-line');
  assert.equal(hostLineOf('0.4.0'), 'same-line');
  assert.equal(hostLineOf('0.5.0-rc.1'), 'other-line');
});

test('check-manifest accepts the widened manifest', () => {
  const r = spawnSync(process.execPath, [ROOT + 'scripts/check-manifest.mjs'], { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, (r.stdout ?? '') + (r.stderr ?? ''));
});

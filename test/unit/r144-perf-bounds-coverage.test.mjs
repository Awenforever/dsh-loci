import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * Round 144 — sanitizer wall-clock bounds are scaled under V8 coverage instrumentation (test-only fix for the CI flake
 * seen on CI run 51688296932, where the windows job's coverage gate failed on two pre-existing timing assertions that
 * had not adopted the convention already used by r113/r114/r117).
 *
 * Node's `--experimental-test-coverage` sets NODE_V8_COVERAGE in the test children (verified with a probe: plain
 * `node --test` → unset; coverage → set to a temp dir) and slows JS roughly 3-6x. The older r110 / r112 performance
 * tests guarded with fixed millisecond ceilings only, so the instrumented run on a slow runner exceeded them
 * (r110 FIX-2: 1000 distinct raw tag variants 6346 ms vs < 4000; r112 FIX-4: 245KB all-[ body 2141 ms vs < 1200).
 * They now use the same `const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;` as r113/r114/r117: plain runs keep
 * the original limits (3000/4000 and 1000/1200/1500/1500 ms), instrumented runs get ×6. A real complexity regression
 * (quadratic overlay / per-'[' scans) is orders of magnitude beyond both, and the plain unit-test step still runs with
 * the unscaled limits before the coverage gate.
 *
 * This guard is static on purpose: it checks that the convention is present and that no wall-clock assertion in the
 * two files was left unscaled, without adding more wall-clock measurements of our own.
 */
const root = join(import.meta.dirname, '..', '..');
const FILES = {
  'r110-reviewer-r106-fixes.test.mjs': ['3000', '4000'],
  'r112-reviewer-r108-fixes.test.mjs': ['1000', '1200', '1500'],
};
const read = (name) => readFileSync(join(root, 'test', 'unit', name), 'utf8');

test('r110 and r112 wall-clock bounds use the existing NODE_V8_COVERAGE perfScale convention; no unscaled ms assertion remains', () => {
  for (const [name, bounds] of Object.entries(FILES)) {
    const src = read(name);
    assert.ok(src.includes('const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;'), `${name} defines perfScale like r113/r114/r117`);
    assert.ok(src.includes('scaled only in that instrumented run'), `${name} explains why the bounds are scaled`);
    // every declared bound is present in its scaled form
    for (const bound of bounds) {
      const scaled = new RegExp(`assert\\.ok\\(ms\\w* < ${bound} \\* perfScale,`);
      const matches = src.match(new RegExp(scaled, 'g')) ?? [];
      const expected = name.startsWith('r112') && bound === '1500' ? 2 : 1;
      assert.equal(matches.length, expected, `${name}: ${bound} ms bound appears scaled ${expected} time(s), found ${matches.length}`);
    }
    // and nothing measures ms against a bare number any more
    const unscaled = src.match(/assert\.ok\(ms\w*\s*<\s*\d+(?!\d)(?!\s*\*\s*perfScale)/g) ?? [];
    assert.deepEqual(unscaled, [], `${name}: every ms assertion must carry * perfScale:\n${unscaled.join('\n')}`);
    // the failure message names both the effective limit and the scale, like the newer perf tests do
    assert.ok(src.includes('(limit ${'), `${name}: failure messages include the effective limit`);
    assert.ok(src.includes('scale ${perfScale})`'), `${name}: failure messages include the scale`);
  }
  // the peers that already followed the convention are untouched and still define the same factor
  for (const peer of ['r113-reviewer-r109-fixes.test.mjs', 'r114-reviewer-r110-probes.test.mjs', 'r117-reviewer-r111-fixes.test.mjs']) {
    const src = read(peer);
    assert.ok(src.includes('const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;'), `${peer} keeps the shared perfScale definition`);
    assert.ok(src.includes('* perfScale'), `${peer} still applies its scale to the wall-clock bound`);
  }
});

import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * Round 145 — finish the wall-clock audit started in round 144. Scanning every test file that reads a monotonic clock
 * (`Date.now()` / `performance.now()` / `hrtime`) for millisecond assertions against numeric limits found two more
 * files that had not adopted the NODE_V8_COVERAGE perfScale convention (r110/r112 got it in round 144):
 *
 *  - test/unit/r109-reviewer-r105-fixes.test.mjs, R109/FIX-2 (sanitizer worst-case linearity): longMs < 6000,
 *    tagsMs < 6000, decoyMs < 3000 — plain limits unchanged, ×6 only in the instrumented coverage run.
 *  - test/unit/answer-eval.test.mjs, "a slow model produces a partial report instead of hanging": elapsed < 5_000 was
 *    the only unguarded assertion in that file. It now uses 5_000 * perfScale, and the stub model's own timeout was
 *    scaled with it (10_000 * perfScale) so that a regression which waits for the model still outlasts the bound and
 *    trips the assertion in the instrumented run too (previously a fixed 30 s stub against a ×6 bound of 30 s was
 *    borderline).
 *
 * The guard below (1) checks those specific files and (2) scans all test files for remaining timing assertions of the
 * conventional shapes (`ms…`, `…Ms`, `elapsed`, `duration…` compared with `< <number>`) that do not carry
 * `* perfScale`. Like r144 it is deliberately static: no new wall-clock measurement.
 */
const root = join(import.meta.dirname, '..', '..');
const read = (rel) => readFileSync(join(root, rel), 'utf8');
const UNIT = 'test/unit/';
const DEFINITION = 'const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;';

test('r109 FIX-2 and answer-eval slow-model bounds are scaled under V8 coverage (stub timeout outlasts the scaled bound)', () => {
  const r109 = read(UNIT + 'r109-reviewer-r105-fixes.test.mjs');
  assert.ok(r109.includes(DEFINITION), 'r109 defines perfScale like the other perf tests');
  for (const [varName, bound] of [['longMs', '6000'], ['tagsMs', '6000'], ['decoyMs', '3000']]) {
    assert.ok(r109.includes(`assert.ok(${varName} < ${bound} * perfScale,`), `r109: ${varName} bound is scaled`);
    assert.ok(r109.includes(`(limit \${${bound} * perfScale} ms, scale \${perfScale})`), `r109: ${varName} message names the effective limit and scale`);
  }
  // each bound appears once in the comparison and once in its failure message — count the assertions themselves
  assert.equal((r109.match(/assert\.ok\(\w+Ms < 6000 \* perfScale,/g) ?? []).length, 2, 'r109: both 6000 ms bounds scaled');
  assert.equal((r109.match(/assert\.ok\(\w+Ms < 3000 \* perfScale,/g) ?? []).length, 1, 'r109: the 3000 ms bound scaled');
  assert.deepEqual(r109.match(/assert\.ok\(\w*Ms < [\d_]+(?![\d_])(?!\s*\*\s*perfScale)/g) ?? [], [], 'r109: no unscaled *Ms assertion remains');

  const evalSrc = read(UNIT + 'answer-eval.test.mjs');
  assert.ok(evalSrc.includes(DEFINITION), 'answer-eval defines perfScale');
  assert.ok(evalSrc.includes('assert.ok(elapsed < 5_000 * perfScale, `should finish quickly, took ${elapsed}ms (limit ${5_000 * perfScale} ms, scale ${perfScale})`);'), 'answer-eval: elapsed bound scaled with limit/scale message');
  assert.equal((evalSrc.match(/setTimeout\(\(\) => resolve\('late'\), 10_000 \* perfScale\)/g) ?? []).length, 1, 'answer-eval: stub timeout scaled to 10 s plain / 60 s instrumented');
  assert.deepEqual(evalSrc.match(/assert\.ok\(elapsed < [\d_]+(?![\d_])(?!\s*\*\s*perfScale)/g) ?? [], [], 'answer-eval: elapsed is not compared with a bare number');
  // the stub timeout must outlast the bound in both modes: 10_000 > 5_000 plain, 60_000 > 30_000 under coverage
  assert.ok(10_000 > 5_000 && 10_000 * 6 > 5_000 * 6, 'stub timeout outlasts the bound in plain and scaled modes');
});

test('no test file compares a wall-clock variable with a bare millisecond limit (all carry * perfScale)', () => {
  const offenders = [];
  const timingSource = /Date\.now\(\)|performance\.now\(\)|hrtime/;
  for (const dir of ['unit', 'integration']) {
    for (const name of readdirSync(join(root, 'test', dir)).filter((f) => f.endsWith('.test.mjs'))) {
      const rel = `test/${dir}/${name}`;
      const src = read(rel);
      // Conventional timing-assertion shapes: assert.ok(<ms|…Ms|elapsed|duration…> < <digits> …) without `* perfScale`.
      const unscaled = src.match(/assert\.(?:ok|equal)\((?:ms\w*|[a-zA-Z]*Ms|elapsed|duration\w*)\s*<\s*[\d_]+(?![\d_])(?!\s*\*\s*perfScale)/g) ?? [];
      for (const hit of unscaled) offenders.push(`${rel}: ${hit}`);
      // Files that mention perfScale must still define it (no half-applied copies).
      if (src.includes('perfScale') && !src.includes(DEFINITION) && !src.includes('* perfScale')) offenders.push(`${rel}: perfScale mentioned without the shared definition`);
    }
  }
  assert.deepEqual(offenders, [], `wall-clock assertions must multiply by perfScale under V8 coverage:\n${offenders.join('\n')}`);
  // sanity: the scan does look at the files we know carry scaling (so an empty result is not a broken regex)
  const known = ['r109-reviewer-r105-fixes.test.mjs', 'r110-reviewer-r106-fixes.test.mjs', 'r112-reviewer-r108-fixes.test.mjs', 'r113-reviewer-r109-fixes.test.mjs', 'r114-reviewer-r110-probes.test.mjs', 'r117-reviewer-r111-fixes.test.mjs', 'answer-eval.test.mjs'];
  for (const name of known) {
    const src = read(UNIT + name);
    assert.ok(timingSource.test(src), `${name} reads a clock`);
    assert.ok(src.includes('perfScale'), `${name} carries the perfScale convention`);
    const scaledShape = src.match(/assert\.ok\((?:ms\w*|[a-zA-Z]*Ms|elapsed|duration\w*|ms)\s*<\s*(?:[\d_]+|limitMs)\s*\*\s*perfScale/g) ?? [];
    assert.ok(scaledShape.length >= 1, `${name} has at least one scaled numeric bound the scanner recognises`);
  }
});

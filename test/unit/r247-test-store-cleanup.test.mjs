import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Round 247 (test hygiene, docs/tests only, no product/version change) — every test that opens a throwaway home
 * must hand `openTestStore` the real `node:test` context `t`, because cleanup is registered with `t.after`.
 *
 * Observed before this round: `test/unit/quarantine-visibility.test.mjs` (3 tests) and
 * `test/unit/tool-output-json.test.mjs` (4 tests) called `openTestStore` with a fake `{ after() {}, before() {} }` context — a fake
 * context whose `after` never runs, so every full `npm test` run leaked 7 `loci-unit-*` directories (138 directories
 * / ~30 MB had accumulated in TEMP). The fix passes the real test context (`test(name, async (t) => ...)` +
 * `openTestStore(t)`) and removes the manual closes; this guard keeps the pattern from returning.
 */

const testDir = join(dirname(fileURLToPath(import.meta.url)), '..');

test('every call of openTestStore receives the real test context t (so t.after cleans the temp home)', () => {
  const offenders = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const p = join(dir, entry.name);
      if (entry.isDirectory()) {
        visit(p);
        continue;
      }
      if (!/\.(mjs|js)$/.test(entry.name)) continue;
      const text = readFileSync(p, 'utf8');
      const call = /openTestStore\s*\(/g;
      let m;
      while ((m = call.exec(text))) {
        const args = text.slice(m.index + m[0].length, m.index + m[0].length + 80);
        if (!/^t(?:\s*[,)])/.test(args)) {
          const line = text.slice(0, m.index).split('\n').length;
          offenders.push(`${p}:${line}`);
        }
      }
    }
  };
  visit(testDir);
  assert.deepEqual(offenders, [], `openTestStore must receive the node:test context t: ${offenders.join(', ')}`);
});

test('the two fixed suites no longer pass a fake after/before context and use async (t)', () => {
  for (const name of ['unit/quarantine-visibility.test.mjs', 'unit/tool-output-json.test.mjs']) {
    const text = readFileSync(join(testDir, name), 'utf8');
    assert.equal(/after\(\)\s*\{\}\s*,\s*before\(\)\s*\{\}/.test(text), false, `${name} must not pass a fake t with no-op after/before`);
    assert.ok(text.includes('openTestStore(t)'), `${name} must call openTestStore(t)`);
    assert.equal((text.match(/async \(t\) =>/g) || []).length >= (text.match(/openTestStore\(t\)/g) || []).length, true, `${name} callbacks must take t`);
  }
});

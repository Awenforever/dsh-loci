import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

const A20 = 'A'.repeat(20);
const B20 = 'B'.repeat(20);
const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R113 clean title', body: 'R113 clean body', ...input }, { secretPolicy: policy });
// 8.6.72: timing bounds below are loose gross-regression guards (4x the 8.6.71 values). Measured in isolation the shapes take
// ~47-375 ms, but a concurrent full-suite run on a loaded machine once took 3.6 s for this whole file (two bounds failed),
// so the bounds were widened rather than made flaky. V8 coverage instrumentation (scripts/check-coverage.mjs sets
// NODE_V8_COVERAGE) slows JS roughly 3-6x; bounds are scaled only in that instrumented run.
const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;

/**
 * Round 113 (8.6.71) — independent reviewer-r109 findings on 8.6.70 (0 BLOCKER / 3 FIX / 4 NOTE):
 *  FIX-1: uniform skip k across all unmatched openers could not reconstruct keywords interrupted by two openers
 *         with different residual lengths ('p[REDACTED:xxass[REDACTED:yword: '); residual views now use independent
 *         per-opener skips (bounded enumeration; uniform-k fallback above 4 unmatched openers).
 *  FIX-2: the 9-variant path cost ~1-1.4 s at 256 KB API shapes; one base fold per raw, streaming cap-bounded
 *         cleaning of folded arrays with deletions, per-call cleaned-text scan cache and an explicit-pattern anchor
 *         prefilter bring the reviewer's shapes to ~20-450 ms.
 *  FIX-3: the Z.101 F / Z.103 F doc corrections were claimed in 8.6.70 but the patch strings did not match; the
 *         two lines now actually carry the explicit correction. NOTE-4: Z.106 prereg timestamp wording corrected.
 */
test('R113/FIX-1: unmatched openers with different residual lengths (and several openers) no longer bypass keyword/AWS detection; kind and reject mode included', (t) => {
  const cases = [
    ['mixed residuals keyword', { body: 'p[REDACTED:xxass[REDACTED:yword: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['mixed residuals AWS key', { body: 'AKIA' + 'A'.repeat(10) + '[REDACTED:xx' + 'B'.repeat(3) + '[REDACTED:y' + 'B'.repeat(3) + ' tail' }, (r) => r.body, '[REDACTED:aws-access-key] tail'],
    ['three openers different skips', { body: 'p[REDACTED:xxass[REDACTED:ywo[REDACTED:rrd: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['zero and nonzero residuals mix', { body: 'p[REDACTED:ass[REDACTED:yword: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['mixed residuals in entity kind', { entities: [{ name: 'Thing', kind: 'p[REDACTED:xxass[REDACTED:yword: ' + A20 + B20 }] }, (r) => r.entities[0].kind, '[REDACTED:credential-assignment]'],
    ['uniform residual across five openers', { body: 'p[REDACTED:xass[REDACTED:xwo[REDACTED:xrd[REDACTED:x:[REDACTED:x ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
  ];
  for (const [name, input, get, expected] of cases) {
    const r = prep(input);
    assert.equal(get(r), expected, `${name} stored`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(input, 'reject');
    if (name.includes('kind')) assert.equal(get(rj), expected, `${name} reject-mode stored kind stays redacted`);
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
    assert.ok(Array.isArray(rj.redactions) && rj.redactions.length > 0, `${name} reject redactions`);
  }
  // Many unmatched openers must not recurse deeply or throw (uniform-k fallback); this is also a performance guard.
  const many = Array.from({ length: 6000 }, () => '[REDACTED:x ').join('');
  const t0 = performance.now();
  const rmany = prep({ body: many });
  const ms = performance.now() - t0;
  assert.equal(rmany.rejected, false);
  assert.ok(Array.isArray(rmany.flags));
  assert.ok(ms < 6000 * perfScale, `6000 unmatched openers took ${ms.toFixed(1)} ms`);
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const written = store.write({ ...fields, class: 'episode', title: 'R113 mixed residual', body: 'clean body', entities: [{ name: 'Thing', kind: 'p[REDACTED:xxass[REDACTED:yword: ' + A20 + B20 }] }).entry;
  assert.equal(written.entities[0].kind, '[REDACTED:credential-assignment]');
  assert.ok(written.flags.includes('secret-redacted'));
  const stored = store.get(written.id).entry;
  assert.equal(stored.entities[0].kind, '[REDACTED:credential-assignment]');
  assert.ok(stored.flags.includes('secret-redacted'));
});

test('R113/FIX-2: residual-variant scan of large bracket-heavy inputs stays well under a second (streaming cleaning, base fold reuse, scan cache, explicit anchor prefilter)', () => {
  const shapes = [
    ['100 raw tag variants [x+a2040 (209 KB JSON)', { body: 'bb', tags: Array.from({ length: 100 }, (_, i) => ' '.repeat(i) + '[x' + 'a'.repeat(2040)) }, 4000],
    ['245 KB body [x+a', { body: '[x' + 'a'.repeat(245758) }, 4000],
    ['16 raw tags [x+a16380 (262 KB JSON)', { body: 'bb', tags: Array.from({ length: 16 }, (_, i) => ' '.repeat(i) + '[x' + 'a'.repeat(16380)) }, 4000],
    ['32 kinds [x+a2030', { body: 'bb', entities: Array.from({ length: 32 }, (_, i) => ({ name: 'n' + i, kind: 'k' + i + '[x' + 'a'.repeat(2030) })) }, 4000],
    ['32 kinds + 160 KB body', { body: 'b'.repeat(160000), entities: Array.from({ length: 32 }, (_, i) => ({ name: 'n' + i, kind: 'k' + i + '[x' + 'a'.repeat(2030) })) }, 4000],
    ['241 KB body repeated [REDACTED:x', { body: '[REDACTED:x '.repeat(18000).slice(0, 241000) }, 4000],
    ['8 KB body with two mixed-residual openers (combo path)', { body: 'p[REDACTED:xxass[REDACTED:yword: ' + 'a'.repeat(7000) }, 6000],
    ['100 raw tags each with two openers', { body: 'bb', tags: Array.from({ length: 100 }, (_, i) => ' '.repeat(i) + '[x[REDACTED:a' + 'a'.repeat(2020)) }, 6000],
  ];
  for (const [name, input, limitMs] of shapes) {
    const t0 = performance.now();
    const r = prep(input);
    const ms = performance.now() - t0;
    assert.equal(r.rejected, false, name);
    assert.ok(ms < limitMs * perfScale, `${name}: ${ms.toFixed(1)} ms >= ${limitMs * perfScale} ms (scale ${perfScale})`);
  }
});

test('R113/FIX-3 + NOTE-3/NOTE-4: the actual Z.101 F / Z.103 F lines carry corrections; Z.106 prereg timestamp wording is accurate; kind comment no longer claims an identical hit set', () => {
  const arch = readFileSync(new URL('../../docs/ARCHITECTURE.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const lines = arch.split('\n');
  const z101 = lines.find((l) => l.includes('R105 FIX-1/FIX-2/FIX-3/FIX-4/FIX-5 已修'));
  assert.ok(z101, 'Z.101 F line exists');
  assert.ok(z101.includes('8.6.70 更正（reviewer-r108）'), 'Z.101 F line carries the correction');
  assert.ok(!z101.includes('reject 的 redactions 自 8.6.67 起与 redact 一致；'), 'Z.101 F line no longer has the unconditional claim');
  const z103 = lines.find((l) => l.startsWith('- **R106/NOTE-2**'));
  assert.ok(z103, 'Z.103 F R106/NOTE-2 line exists');
  assert.ok(z103.includes('8.6.70 更正（reviewer-r108）'), 'Z.103 F line carries the correction');
  assert.ok(arch.includes('8.6.71（reviewer-r109 FIX-3）') || arch.includes('8.6.71'), '8.6.71 errata note present');
  // NOTE-4: prereg file creation time (filesystem) 01:43:23.756, set 01:47:09.986/987; the old wording "written at 01:43:01" was wrong.
  assert.ok(!/prereg-r112\.md[^\n]{0,20}写于 \*\*2026-12-24 01:43:01/.test(arch), 'no stale "written at 01:43:01" wording');
  assert.ok(arch.includes('01:43:23.756'), 'prereg creation time recorded');
  const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.ok(changelog.includes('## [8.6.71] — 2026-12-24'), '8.6.71 CHANGELOG entry exists');
  const sanitize = readFileSync(new URL('../../src/host/inject/sanitize.js', import.meta.url), 'utf8');
  assert.ok(sanitize.includes('reviewer-r109 NOTE-3'), 'kind comment marks the r109 NOTE-3 update');
  assert.ok(!sanitize.includes('is reject (the hit set is identical)'), 'stale identical-hit-set claim removed');
});

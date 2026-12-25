import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const A20 = 'A'.repeat(20);
const B20 = 'B'.repeat(20);
const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R110 clean title', body: 'R110 clean body', ...input }, { secretPolicy: policy });
// R144: same convention as r113/r114/r117 — V8 coverage instrumentation (`node --test --experimental-test-coverage`, the
// coverage gate) sets NODE_V8_COVERAGE in the test children and slows JS roughly 3-6x, so these wall-clock bounds are
// scaled only in that instrumented run. Plain `npm test` runs keep the original limits and still fail on a regression.
const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;

/**
 * Round 110 (8.6.68) — independent reviewer-r106 findings on 8.6.67 (0 BLOCKER / 2 FIX / 4 NOTE):
 *  R110/FIX-1 (Medium, security): token-class patterns (openai-key, credential-assignment, presigned-url, bearer,
 *        npm-token, …) stop at '['; an embedded or leading forged/known [REDACTED:...] block cut the match and left
 *        the suffix plaintext. A placeholder-folded scan view (closed blocks erased, unclosed '[REDACTED:' erased)
 *        now maps those matches back to a raw interval that covers the block, so the whole credential is one
 *        placeholder. (CJK and connection-string already matched across '[' since R109.)
 *  R110/FIX-2 (Medium, performance): applyGluedOverlay used candidates.find per atom/interval (O(V^2) across raw tag
 *        variants) and repeated raw variants were scanned/added wholesale. Candidate ids are now precomputed and
 *        identical raw variants are processed once; 4000 identical raw tag variants should be near-instant, not ~6 s.
 */
test('R110/FIX-1: token-class credentials cut by an embedded, leading or unclosed forged/known placeholder are removed completely in fields and tags', () => {
  const cases = [
    ['openai inline forged', { body: 'sk-' + A20 + '[REDACTED:fake]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['openai inline forged + control', { body: 'sk-' + A20 + '\u0001[REDACTED:fake]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['openai inline known + control', { body: 'sk-' + A20 + '\u0001[REDACTED:openai-key]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['openai placeholder before value', { body: 'sk-[REDACTED:fake]' + 'Q'.repeat(20) }, (r) => r.body, '[REDACTED:openai-key]'],
    ['credential-assignment forged + control', { body: 'password: ' + A20 + '\u0001[REDACTED:fake]' + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['credential-assignment placeholder before value', { body: 'password: [REDACTED:fake]ABCDEFGHIJKLMNOP' }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['openai unclosed placeholder', { body: 'sk-' + A20 + '\u0001[REDACTED:fake' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['presigned forged + control', { body: 'https://x.test/p?sig=ABCDEFGHIJKLMNOP\u0001[REDACTED:fake]QRSTUVWXYZ012345&x=1' }, (r) => r.body, 'https://x.test/p[REDACTED:presigned-url]&x=1'],
    ['title forged', { title: 'sk-' + A20 + '[REDACTED:fake]' + B20 }, (r) => r.title, '[REDACTED:openai-key]'],
    ['tag forged + control', { tags: ['sk-' + A20 + '\u0001[REDACTED:fake]' + B20] }, (r) => r.tags[0], '[REDACTED:openai-key]…'],
    ['high entropy cut by placeholder', { body: 'aB3dE5fG7hI9jK2lM4n[REDACTED:fake]O6pQ8rS0tU1vW2xY4zA6cD8' }, (r) => r.body, '[REDACTED:high-entropy-token]'],
  ];
  for (const [name, input, get, expected] of cases) {
    const r = prep(input);
    assert.equal(get(r), expected, `${name} stored value`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(input, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  // Plain placeholder mentions are not credentials and stay untouched.
  const benign = prep({ body: 'the docs mention [REDACTED:fake] and [REDACTED:openai-key] as placeholder labels' });
  assert.equal(benign.body, 'the docs mention [REDACTED:fake] and [REDACTED:openai-key] as placeholder labels');
  assert.equal(benign.flags.includes('secret-redacted'), false);
});

test('R110/FIX-2: many identical or near-identical raw tag variants sharing one cleaned tag do not make the overlay quadratic', () => {
  const raw = '密\u0001码:abcdef '.repeat(4).trimEnd();
  const tags = Array.from({ length: 4000 }, () => raw);
  const t0 = Date.now();
  const r = prep({ title: 'R110 perf title', body: 'R110 clean body', tags });
  const msIdentical = Date.now() - t0;
  assert.equal(r.tags.length, 1);
  assert.equal(r.tags[0], '[REDACTED:credential-assignment-cjk] '.repeat(4).trimEnd());
  assert.equal((r.tags[0].match(/\[REDACTED:credential-assignment-cjk\]/g) || []).length, 4);
  assert.ok(msIdentical < 3000 * perfScale, `4000 identical raw tag variants took ${msIdentical} ms (limit ${3000 * perfScale} ms, scale ${perfScale})`);

  // Truly distinct raw strings (leading space counts 0..999 differ, so dedupe by raw cannot skip them) that all
  // clean to the same tag. NOTE: an earlier version used i % 37 (only 37 unique); reviewer-r107 NOTE-2 caught that.
  const distinct = Array.from({ length: 1000 }, (_, i) => ' '.repeat(i) + raw);
  assert.equal(new Set(distinct).size, 1000);
  assert.equal(new Set(distinct.map((tag) => tag.trim())).size, 1);
  const t1 = Date.now();
  const r2 = prep({ title: 'R110 perf title', body: 'R110 clean body', tags: distinct });
  const msDistinct = Date.now() - t1;
  assert.equal(r2.tags.length, 1);
  assert.equal(r2.tags[0], r.tags[0]);
  assert.ok(msDistinct < 4000 * perfScale, `1000 actually distinct raw tag variants took ${msDistinct} ms (limit ${4000 * perfScale} ms, scale ${perfScale})`);
});

test('R110/NOTE-2: glued/folded extra reads are always redact-mode, so their hits match redact; primary reject may still list extra chained pattern names', () => {
  // Glued read: fixed to 'redact' mode, so the earlier presigned-url pattern cannot match across the placeholder.
  const body = '?si\u0001g=sk-' + A20;
  const rr = prep({ title: 'clean title', body });
  const rj = prep({ title: 'clean title', body }, 'reject');
  assert.equal(rr.body, '?si g=[REDACTED:openai-key]');
  assert.deepEqual(rr.redactions, ['openai-key']);
  assert.deepEqual(rj.redactions, ['openai-key']);
  assert.equal(rj.rejected, true);
  assert.ok(rj.flags.includes('secret-redacted'));
  // Primary read: reject keeps the unredacted text for a later pattern, so it can report an extra chained name.
  const primary = prep({ title: 'clean title', body: 'password: sk-' + A20 });
  const primaryRejected = prep({ title: 'clean title', body: 'password: sk-' + A20 }, 'reject');
  assert.equal(primary.body, 'password: [REDACTED:openai-key]');
  assert.deepEqual(primary.redactions, ['openai-key']);
  assert.equal(primaryRejected.rejected, true);
  assert.deepEqual(primaryRejected.redactions, ['openai-key', 'credential-assignment']);
  assert.ok(primaryRejected.flags.includes('secret-redacted'));
});

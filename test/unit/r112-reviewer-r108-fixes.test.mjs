import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

const A20 = 'A'.repeat(20);
const B20 = 'B'.repeat(20);
const Q20 = 'Q'.repeat(20);
const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R112 clean title', body: 'R112 clean body', ...input }, { secretPolicy: policy });
// R144: same convention as r113/r114/r117 — V8 coverage instrumentation (`node --test --experimental-test-coverage`, the
// coverage gate) sets NODE_V8_COVERAGE in the test children and slows JS roughly 3-6x, so these wall-clock bounds are
// scaled only in that instrumented run. Plain `npm test` runs keep the original limits and still fail on a regression.
const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;

/**
 * Round 112 (8.6.70) — independent reviewer-r108 findings on 8.6.69 (0 BLOCKER / 4 FIX / 3 NOTE):
 *  FIX-1: entities[].kind still used old scanSecrets; now scanFieldSecrets (fold + span overlay, always redact).
 *  FIX-2: unmatched '[REDACTED:' / '[' erased only the opener, leaving residual placeholder text that cut keywords,
 *         prefixes, fixed headers and uppercase-restricted patterns; folded scan now tries 0..8 residual-char erasures.
 *  FIX-3: pendingPrefixStart was used as both interval start and end, losing the last char when a match ended there;
 *         fold now returns startMap + endMap and intervals use the real final raw index.
 *  FIX-4: per-'[' 2048-char depth scans were O(n*2048) (256 KB API input ~1.6-2.7 s); bracket matching is now an
 *         O(n) stack table (measured ~20-60 ms for the reviewer's 8 KB/245 KB/16x16000 inputs).
 *  NOTE-2: JSON quoted keys ('"password":"…"') were missed; credential-assignment now allows an optional closing
 *         quote after the keyword.
 */
test('R112/FIX-1: entities[].kind goes through folded span scanning; malformed placeholder blocks no longer leave suffix plaintext or escape rejection', (t) => {
  const cases = [
    ['mid empty name', 'sk-' + A20 + '[REDACTED:]' + B20, '[REDACTED:openai-key]'],
    ['leading empty name', 'sk-[REDACTED:]' + Q20, '[REDACTED:openai-key]'],
    ['password with fake placeholder', 'password: [REDACTED:fake]ABCDEFGHIJKLMNOP', '[REDACTED:credential-assignment]'],
    ['legal block plus extra ]', 'sk-' + A20 + '[REDACTED:fake]]' + B20, '[REDACTED:openai-key]'],
    ['pending tail at last char', 'sk-' + A20 + 'B'.repeat(19) + '[REDACTED:fake]]][B', '[REDACTED:openai-key]'],
  ];
  for (const [name, kind, expected] of cases) {
    const r = prep({ entities: [{ name: 'Thing', kind }] });
    assert.equal(r.entities[0].kind, expected, `${name} kind`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep({ entities: [{ name: 'Thing', kind }] }, 'reject');
    assert.equal(rj.entities[0].kind, expected, `${name} reject-mode stored kind stays redacted`);
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const written = store.write({ ...fields, class: 'episode', title: 'R112 kind gap', body: 'clean body', entities: [{ name: 'Thing', kind: 'sk-[REDACTED:]' + Q20 }] }).entry;
  assert.equal(written.entities[0].kind, '[REDACTED:openai-key]');
  assert.ok(written.flags.includes('secret-redacted'));
  const stored = store.get(written.id).entry;
  assert.equal(stored.entities[0].kind, '[REDACTED:openai-key]');
  assert.ok(stored.flags.includes('secret-redacted'));
  const updated = store.update(written.id, { title: 'R112 kind gap edited', expectedRevision: written.revision }).entry;
  assert.equal(updated.entities[0].kind, '[REDACTED:openai-key]');
  assert.ok(updated.flags.includes('secret-redacted'));
});

test('R112/FIX-2: unclosed placeholder residue inside keywords, prefixes, AWS keys or PEM headers is erased by residual-offset folded views', () => {
  const cases = [
    ['closed control', { body: 'pass[REDACTED:x]word: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['keyword cut by unclosed [REDACTED:x', { body: 'pass[REDACTED:xword: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['keyword cut by unclosed literal without residue', { body: 'pass[REDACTED:word: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['keyword cut by plain unmatched [ with residue', { body: 'pass[xxxxword: ' + A20 + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['openai prefix cut by unclosed [REDACTED:x', { body: 's[REDACTED:xk-' + A20 + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['openai prefix cut by unclosed [REDACTED:fake', { body: 's[REDACTED:fatek-' + A20 + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['AWS key cut by unclosed [REDACTED:x', { body: 'AKIA' + 'A'.repeat(10) + '[REDACTED:x' + 'B'.repeat(6) + ' tail' }, (r) => r.body, '[REDACTED:aws-access-key] tail'],
    ['PEM header cut by unclosed [REDACTED:x', { body: '-----BEGIN [REDACTED:xPRIVATE KEY-----\nBODYSECRET1234567890\n-----END PRIVATE KEY-----' }, (r) => r.body, '[REDACTED:private-key]'],
  ];
  for (const [name, input, get, expected] of cases) {
    const r = prep(input);
    assert.equal(get(r), expected, `${name} stored value`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected`);
    const rj = prep(input, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
});

test('R112/FIX-3: a credential whose match ends on the first kept character after an unclosed opener still covers and removes that real final character', () => {
  const openai = 'sk-' + A20 + 'B'.repeat(19) + '[REDACTED:fake]]][B';
  const ro = prep({ body: openai });
  assert.equal(ro.body, '[REDACTED:openai-key]');
  assert.deepEqual(ro.redactions, ['openai-key']);
  assert.ok(ro.flags.includes('secret-redacted'));
  assert.equal(prep({ body: openai }, 'reject').rejected, true);

  const h = 'aB3dE5fG7hI9jK2lM4nO6pQ8rS0tU1vW2xY4zA6cD8';
  assert.equal(h.length, 42);
  const raw = h.slice(0, 41) + '[REDACTED:fake]]][' + h.slice(41);
  const rh = prep({ body: raw });
  assert.equal(rh.body, '[REDACTED:high-entropy-token]');
  assert.deepEqual(rh.redactions, ['high-entropy-token']);
  assert.equal(prep({ body: raw }, 'reject').rejected, true);
});

test('R112/FIX-4: bracket-heavy inputs stay fast (O(n) stack folding; no per-[ 2048-char scans)', () => {
  const t0 = Date.now();
  const body8k = prep({ title: 'R112 perf title', body: '['.repeat(8192) });
  const ms8k = Date.now() - t0;
  assert.equal(body8k.body.length, 8192);
  assert.ok(ms8k < 1000 * perfScale, `8KB all-[ body took ${ms8k} ms (limit ${1000 * perfScale} ms, scale ${perfScale})`);

  const t1 = Date.now();
  const bodyBig = prep({ title: 'R112 perf title', body: '['.repeat(245760) });
  const msBig = Date.now() - t1;
  assert.equal(bodyBig.body.length, 8192);
  assert.ok(msBig < 1200 * perfScale, `245KB all-[ body took ${msBig} ms (limit ${1200 * perfScale} ms, scale ${perfScale})`);

  // 16 distinct raw tags (distinct leading prefix chars so seenRaw cannot dedupe) each with 16000 '['; JSON ~256 KB.
  const rawTags = Array.from({ length: 16 }, (_, i) => 't' + String.fromCharCode(97 + i) + '['.repeat(16000));
  assert.equal(new Set(rawTags).size, 16);
  const t2 = Date.now();
  const tagHeavy = prep({ title: 'R112 perf title', body: 'R112 clean body', tags: rawTags });
  const msTags = Date.now() - t2;
  assert.equal(tagHeavy.tags.length, 16);
  assert.ok(msTags < 1500 * perfScale, `16 bracket-heavy tags took ${msTags} ms (limit ${1500 * perfScale} ms, scale ${perfScale})`);

  const t3 = Date.now();
  const repeated = prep({ title: 'R112 perf title', body: '[REDACTED:'.repeat(819) });
  const msRepeated = Date.now() - t3;
  assert.equal(repeated.body.length, 8190);
  assert.ok(msRepeated < 1500 * perfScale, `8KB repeated [REDACTED: took ${msRepeated} ms (limit ${1500 * perfScale} ms, scale ${perfScale})`);
});

test('R112/NOTE-2: JSON/JSON5 quoted credential keys are detected, redacted or rejected; benign JSON stays untouched', () => {
  const json = '{"password":"ABCDEFGHIJKLMNOPQRSTUVWXYZ"}';
  const r = prep({ body: json });
  assert.ok(r.flags.includes('secret-redacted'));
  assert.ok(r.redactions.includes('credential-assignment'));
  assert.equal(r.body.includes('ABCDEFGHIJKLMNOPQRSTUVWXYZ'), false);
  assert.ok(r.body.includes('[REDACTED:credential-assignment]'));
  assert.equal(r.rejected, false);
  const rj = prep({ body: json }, 'reject');
  assert.equal(rj.rejected, true);
  assert.ok(rj.flags.includes('secret-redacted'));

  const withBlock = '{"api_key":"ABCDEFGHIJKLMNOP[REDACTED:]QRSTUVWXYZ"}';
  const rb = prep({ body: withBlock });
  assert.ok(rb.flags.includes('secret-redacted'));
  assert.equal(rb.body.includes('QRSTUVWXYZ'), false);
  assert.equal(prep({ body: withBlock }, 'reject').rejected, true);

  const single = "{'access_token': 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'}";
  const rs = prep({ body: single });
  assert.ok(rs.flags.includes('secret-redacted'));
  assert.equal(prep({ body: single }, 'reject').rejected, true);

  const benign = '{"note":"Use [REDACTED:api-key] for docs","items":["a","b"]}';
  const rg = prep({ body: benign });
  assert.equal(rg.body, benign);
  assert.equal(rg.flags.includes('secret-redacted'), false);
});

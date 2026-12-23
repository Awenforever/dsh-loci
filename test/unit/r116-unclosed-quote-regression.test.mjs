import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R116 clean title', body }, { secretPolicy: policy });

/**
 * Round 116 (8.6.74) — fixes a regression introduced in 8.6.73 while fixing reviewer-r109 NOTE-1/NOTE-2: the quoted
 * branches require a CLOSING quote, and the unquoted fallback branch started directly with a token-class character, so a
 * value with an OPENING quote but no closing quote (or a closing quote beyond the scan cap) was stored verbatim with
 * flags [] (e.g. password: "ABCDEFGHIJKLMNOPQRSTUVWXYZ, 密码: "abcdefghijklmn). 8.6.72 matched the token prefix through
 * its optional-opening-quote fallback. 8.6.74 restores that fallback for English and CJK while keeping the 8.6.73 wins:
 * closed quoted values with punctuation/spaces/escapes are still replaced whole, and quoted prose / Chinese prose
 * values are still not flagged. 8.6.76 (round 118, reviewer-r112 FIX-1): an unclosed quoted value with an opening
 * quote and >=16 token-class chars now consumes the whole escape-aware non-space run (literal \\t / \\n / \\" / \\'
 * included), so punctuation and escaped suffixes after the token prefix are redacted too (superset of 8.6.72/8.6.74;
 * whitespace still ends the run); it is flagged and rejected.
 */
test('R116/unclosed quote regression: opening-quote credentials without a closing quote are detected and redacted again (English, JSON-like, CJK, single quote)', () => {
  const cases = [
    ['unclosed double quote token', 'password: "ABCDEFGHIJKLMNOPQRSTUVWXYZ', '[REDACTED:credential-assignment]', ''], 
    ['unclosed double quote JSON-like', '{"password":"ABCDEFGHIJKLMNOPQRSTUVWXYZ', '{"[REDACTED:credential-assignment]', ''], 
    ['unclosed single quote', "password: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ", '[REDACTED:credential-assignment]', ''], 
    ['unclosed double quote punctuation suffix now consumed whole', 'password: "ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ', '[REDACTED:credential-assignment]', '8.6.76-escape-aware-nonspace-run'],
    ['unclosed CJK double quote', '密码: "abcdefghijklmn', '[REDACTED:credential-assignment-cjk]', ''], 
    ['unclosed CJK double quote punctuation', '密码: "abcdefghijklmn!@#', '[REDACTED:credential-assignment-cjk]', ''], 
    ['unclosed CJK single quote', "口令: 'abcdefghijklmn", '[REDACTED:credential-assignment-cjk]', ''], 
  ];
  for (const [name, body, expected, mode] of cases) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored (${mode})`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.ok(r.redactions.length > 0, `${name} redaction name`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(body, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  // A very long unclosed quoted value (well beyond the body cap) must not end up stored unredacted just because its
  // closing quote is beyond the scan cap.
  const long = prep('password: "' + 'A'.repeat(30000));
  assert.ok(long.flags.includes('secret-redacted'), 'long unclosed quoted value flagged');
  assert.ok(long.body.includes('[REDACTED:credential-assignment]'), 'long unclosed quoted value redacted');
  assert.ok(long.body.length <= 8192, 'stored body stays within the body cap');
});

test('R116/8.6.73 wins retained: closed quoted values with punctuation are still replaced whole; benign quoted prose and Chinese prose values remain unflagged', () => {
  const wins = [
    ['punctuation suffix', '{"password":"ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"}', '{"[REDACTED:credential-assignment]}'],
    ['space in value', '{"password":"ABCDEFGHIJKLMNOP QRSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}'],
    ['escape in value', '{"password":"ABCDEFGHIJKLMNOP\\u0051RSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}'],
    ['fold block', '{"api_key":"ABCDEFGHIJKLMNOP[REDACTED:]QRSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}'],
    ['CJK quoted', '{"密码":"abcdefghijklmn"}', '{"[REDACTED:credential-assignment-cjk]}'],
    ['CJK quoted space', '{"密码":"abcdefghijkl mnop"}', '{"[REDACTED:credential-assignment-cjk]}'],
    ['JSON Authorization Basic', '{"Authorization":"Basic dXNlcjpwYXNzd29yZA=="}', '{"[REDACTED:basic-auth-header]}'],
  ];
  for (const [name, body, expected] of wins) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(prep(body, 'reject').rejected, true, `${name} reject`);
  }
  for (const benign of [
    '{"password":"must be at least 16 characters"}',
    '{"password":"short"}',
    '{"密码":"请输入至少六位字符"}',
    '{"口令":"请输入六位以上密码"}',
    'the text mentions "password": documentation only',
    '{"note":"Use [REDACTED:api-key] for docs","items":["a","b"]}',
  ]) {
    const r = prep(benign);
    assert.equal(r.body, benign, `benign unchanged: ${benign}`);
    assert.equal(r.flags.includes('secret-redacted'), false, `benign unflagged: ${benign}`);
    assert.equal(prep(benign, 'reject').rejected, false, `benign reject false: ${benign}`);
  }
});

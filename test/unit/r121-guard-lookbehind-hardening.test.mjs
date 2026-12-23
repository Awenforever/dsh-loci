import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R121 clean title', body }, { secretPolicy: policy });

/**
 * Round 121 (8.6.79) — fixes reviewer-r115 FIX-1 (Medium, new security regression in 8.6.78) and the lead's adversarial
 * fuzz finding on the same guard lookbehind.
 *  8.6.78 put the ASCII word-boundary lookbehind (?<![A-Za-z0-9_]) on the COMBINED keyword list (English + CJK). The CJK
 *  primary regex has NO left word boundary, so `wifi密码：`, `ab密码：`, `x密码：`, `\a密码：` are recognized as CJK
 *  assignments by the scan; but the guard saw an ASCII word char before 密 and did not fire. The closed branch then
 *  swallowed the later assignment's opening quote as its own closing quote and the later value stayed in plaintext:
 *    password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码："S3CR3T-VALUE_9876543210"
 *    -> 8.6.78 stored [REDACTED:credential-assignment]S3CR3T-VALUE_9876543210" (redact rejected false)
 *    -> 8.6.79 stores [REDACTED:credential-assignment] wifi[REDACTED:credential-assignment-cjk]
 *  8.6.79 applies the ASCII lookbehind ONLY to the English keyword alternatives; the CJK alternatives have NO lookbehind
 *  (BODY = (?:(?<![A-Za-z0-9_])(?:<English list>)["']?\s*[:：=]|(?:<CJK list>)["']?\s*[:：=])). So wifi密码：/ab密码：/
 *  1a密码：/_a密码：/\ab密码：/\x密码： all stop the earlier run and the later CJK assignment is matched and redacted
 *  by the global scan. English mypassword:/notpassword:/myapi_key: still do not trigger the guard (word-boundary
 *  lookbehind on English alternatives), so closed values containing them stay whole-redacted. English keywords remain
 *  subject to the main pattern's \b boundary: \apassword:/_password:/xpassword: are not supported keyword forms in any
 *  version (not parsed as password assignments); CJK keywords have no \b, which is exactly why the guard must not
 *  suppress them.
 */
test('R121/r115 FIX-1: CJK keyword preceded by ASCII word chars or escape sequences (wifi密码：/ab密码：/\ab密码：/x密码：/_密码：) no longer leaks the later value', () => {
  const cases = [
    ['EN then wifi密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] wifi[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then ab密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV ab密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] ab[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then 1a密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV 1a密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] 1a[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then _a密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV _a密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] _a[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then \\ab密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV \\ab密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] \\ab[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['CJK then x密码', '密码："abcdefgh x密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] x[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then \\x密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV \\x密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] \\x[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then \\a密码', 'password: "ABCDEFGHIJKLMNOPQRSTUV \\a密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] \\a[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['CJK then \\a密码', '密码："abcdefgh \\a密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] \\a[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['CJK then _密码', '密码："abcdefgh _密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] _[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['CJK then \\x口令', '密码："abcdefgh \\x口令："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] \\x[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN then _令牌', 'password: "ABCDEFGHIJKLMNOPQRSTUV _令牌："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] _[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
  ];
  for (const [name, body, expected, secret] of cases) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.equal(r.body.includes(secret), false, `${name} later secret absent`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(body, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
  }
});

test('R121/English word-boundary lookbehind keeps mypassword:/notpassword:/myapi_key: inside closed values whole and R120/R119 boundaries unchanged', () => {
  for (const [body, expected] of [
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV mypassword: hello"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV notpassword: hello"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV myapi_key: hello and more"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV other text"}', '{"[REDACTED:credential-assignment]}'],
  ]) {
    const r = prep(body);
    assert.equal(r.body, expected, `stored: ${body}`);
    assert.ok(r.flags.includes('secret-redacted'), `flag: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject: ${body}`);
  }
  for (const benign of ['{"password":"must be at least 16 characters"}', '{"password":"short"}', '{"密码":"请输入至少六位字符"}', '{"password":"short\\"quote"}']) {
    const r = prep(benign);
    assert.equal(r.body, benign, `benign unchanged: ${benign}`);
    assert.equal(r.flags.includes('secret-redacted'), false, `benign unflagged: ${benign}`);
  }
  // R120 fixed cases stay fixed.
  assert.equal(prep('password: "ABCDEFGHIJKLMNOPQRSTUV \\password: "S3CR3T-VALUE_9876543210"').body, '[REDACTED:credential-assignment] \\[REDACTED:credential-assignment]');
  assert.equal(prep('password: "ABCDEFGHIJKLMNOPQRSTUV\'password: "S3CR3T-VALUE_9876543210"').body, '[REDACTED:credential-assignment][REDACTED:credential-assignment]');
  // Existing boundaries unchanged.
  assert.equal(prep('password: "ABCDEFGHIJKLMNOP\\ more text').body, '[REDACTED:credential-assignment]\\ more text');
});

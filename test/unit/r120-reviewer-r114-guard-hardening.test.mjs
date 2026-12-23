import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R120 clean title', body }, { secretPolicy: policy });

/**
 * Round 120 (8.6.78) — fixes reviewer-r114's 3 FIX on 8.6.77's assignment-boundary guard.
 *  FIX-1 (Medium, security bypass): the closed-body escape atom `\\.` consumed `\p` / `\a` / `\密` of a later
 *         assignment, skipping the first keyword character so the guard never fired:
 *         password: "ABCDEFGHIJKLMNOPQRSTUV \password: "S3CR3T-VALUE_9876543210"  ->  8.6.77 kept the later secret
 *         in plaintext after the placeholder. 8.6.78 checks the guard after the backslash too, so escape atoms cannot
 *         smuggle an assignment; both values are redacted (backslash remains between the placeholders).
 *  FIX-2 (Medium, regression vs 8.6.72): when the next assignment directly touched punctuation
 *         (password: "TOKEN'password: "S3CR3T…", comma/semicolon variants, CJK apostrophe variants), the guard made the
 *         closed branch fail but the unclosed branch swallowed the punctuation and the later keyword, so the later
 *         value stayed plaintext. 8.6.78 checks the guard at every position inside unclosed bodies as well, so the
 *         unclosed run stops before the next keyword and the global scan matches/redacts the later assignment.
 *  FIX-3 (Low, new over-redaction): the English guard lacked a word-boundary lookbehind, so `mypassword:`/`notpassword:`
 *         inside a legitimate closed value stopped it early (only prefix redacted). 8.6.78 adds
 *         (?<![A-Za-z0-9_]) before the keyword list so embedded suffixes of longer ASCII words do not trigger it;
 *         values like {"password":"ABCDEFGHIJKLMNOPQRSTUV mypassword: hello"} are whole-redacted again.
 * Known existing limits (reviewer-r114 NOTE-1/NOTE-2, unchanged): unicode-escaped keywords (\u0070assword:) and
 * English keywords with fullwidth colon (password：) are not recognized in any version (Z.116 F).
 */
test('R120/FIX-1 + FIX-2: backslash-escaped keyword lookalikes and punctuation-adjacent later assignments are both redacted, never leaving the later secret in redact output', () => {
  const cases = [
    ['EN backslash + password', 'password: "ABCDEFGHIJKLMNOPQRSTUV \\password: "S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] \\[REDACTED:credential-assignment]', 'S3CR3T-VALUE_9876543210'],
    ['EN backslash + api_key', 'password: "ABCDEFGHIJKLMNOPQRSTUV \\api_key: "sk_TEST_0123456789ABCDEF"', '[REDACTED:credential-assignment] \\[REDACTED:credential-assignment]', 'sk_TEST_0123456789ABCDEF'],
    ['CJK backslash + 密码', '密码："abcdefgh \\密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] \\[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN apostrophe-adjacent password', 'password: "ABCDEFGHIJKLMNOPQRSTUV\'password: "S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment][REDACTED:credential-assignment]', 'S3CR3T-VALUE_9876543210'],
    ['EN comma-adjacent password', 'password: "ABCDEFGHIJKLMNOPQRSTUV,password: "S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment][REDACTED:credential-assignment]', 'S3CR3T-VALUE_9876543210'],
    ['EN semicolon-adjacent api_key', 'password: "ABCDEFGHIJKLMNOPQRSTUV;api_key: "sk_TEST_0123456789ABCDEF"', '[REDACTED:credential-assignment][REDACTED:credential-assignment]', 'sk_TEST_0123456789ABCDEF'],
    ['CJK apostrophe-adjacent 密码', '密码："abcdefgh\'密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk][REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['EN baseline whitespace multi-assignment', 'password: "ABCDEFGHIJKLMNOPQRSTUV other text password: "S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] other text [REDACTED:credential-assignment]', 'S3CR3T-VALUE_9876543210'],
    ['CJK baseline whitespace multi-assignment', '密码："abcdefgh other text 密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] other text [REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
  ];
  for (const [name, body, expected, secret] of cases) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.equal(r.body.includes(secret), false, `${name} later secret absent`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(body, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
});

test('R120/FIX-3: ASCII word-boundary lookbehind keeps embedded mypassword:/notpassword: inside closed values from stopping the match early; benign prose and existing boundaries unchanged', () => {
  for (const [body, expected] of [
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV mypassword: hello"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV notpassword: hello"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV myapi_key: hello and more"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV other text"}', '{"[REDACTED:credential-assignment]}'],
  ]) {
    const r = prep(body);
    assert.equal(r.body, expected, `stored: ${body}`);
    assert.ok(r.flags.includes('secret-redacted'), `flag: ${body}`);
    assert.equal(r.rejected, false, `redact rejected flag: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject: ${body}`);
  }
  for (const benign of ['{"password":"must be at least 16 characters"}', '{"password":"short"}', '{"密码":"请输入至少六位字符"}', '{"password":"short\\"quote"}']) {
    const r = prep(benign);
    assert.equal(r.body, benign, `benign unchanged: ${benign}`);
    assert.equal(r.flags.includes('secret-redacted'), false, `benign unflagged: ${benign}`);
  }
  // Existing boundaries are unchanged: literal backslash+space stops before the backslash and leaves later text.
  const bs = prep('password: "ABCDEFGHIJKLMNOP\\ more text');
  assert.equal(bs.body, '[REDACTED:credential-assignment]\\ more text');
  assert.ok(bs.flags.includes('secret-redacted'));
});

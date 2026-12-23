import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R119 clean title', body }, { secretPolicy: policy });

/**
 * Round 119 (8.6.77) — fixes reviewer-r113's FIX-1 (Medium, security regression) and NOTE-2 on 8.6.75/8.6.76.
 *  FIX-1: the closed-quote branches (8.6.73+) could span across spaces/ordinary text and treat the opening quote of a
 *         LATER assignment as the closing quote of an earlier UNCLOSED value, leaving the later value in plaintext:
 *         password: "ABCDEFGHIJKLMNOPQRSTUV other text password: "S3CR3T-VALUE_9876543210"
 *         -> 8.6.75/8.6.76 stored [REDACTED:credential-assignment]S3CR3T-VALUE_9876543210" (redact rejected false),
 *            while 8.6.72 redacted both. 8.6.77 closed-quote bodies refuse to consume a new credential-key assignment
 *            introducer (English or CJK keyword + optional quote + := / ：) at any position, so the first value is handled
 *            by the unclosed branch and the global scan then matches the second assignment normally. Verified for
 *            English/CJK same-key, password→api_key, CJK→English, English→CJK and closed-first-then-second: both values
 *            are placeholders, the later secret is absent, flags secret-redacted, redact rejected false, reject true.
 *  NOTE-2: unclosed branches are split per opening quote so the other quote type is ordinary text (an apostrophe inside
 *         an unclosed double-quoted value no longer stops the run), and a lone trailing backslash at EOF is consumed.
 *         A literal backslash+space still ends the run before the backslash (documented boundary).
 */
test('R119/FIX-1: unclosed first assignment no longer swallows the opening quote of a later assignment; both secrets are redacted across English/CJK/mixed keys', () => {
  const cases = [
    ['EN same key', 'password: "ABCDEFGHIJKLMNOPQRSTUV other text password: "S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] other text [REDACTED:credential-assignment]', 'S3CR3T-VALUE_9876543210'],
    ['EN different keys', 'password: "ABCDEFGHIJKLMNOPQRSTUV next api_key: "sk_TEST_0123456789ABCDEF"', '[REDACTED:credential-assignment] next [REDACTED:credential-assignment]', 'sk_TEST_0123456789ABCDEF'],
    ['CJK same key', '密码："abcdefgh other text 密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] other text [REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['CJK then EN', '密码："abcdefgh other text api_key: "sk_TEST_0123456789ABCDEF"', '[REDACTED:credential-assignment-cjk] other text [REDACTED:credential-assignment]', 'sk_TEST_0123456789ABCDEF'],
    ['EN then CJK', 'password: "ABCDEFGHIJKLMNOPQRSTUV other text 密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] other text [REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['closed first then second', 'password: "ABCDEFGHIJKLMNOP!@#QRST" api_key: "ABCDEFGHIJKLMNOPQRSTUV"', '[REDACTED:credential-assignment] [REDACTED:credential-assignment]', 'ABCDEFGHIJKLMNOP!@#QRST'],
    ['JSON then second key', '{"password":"ABCDEFGHIJKLMNOPQRSTUV other text password: "S3CR3T-VALUE_9876543210"}', '{"[REDACTED:credential-assignment] other text [REDACTED:credential-assignment]}', 'S3CR3T-VALUE_9876543210'],
  ];
  for (const [name, body, expected, secret] of cases) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.equal(r.body.includes(secret), false, `${name} later secret absent`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.ok(r.redactions.length > 0, `${name} redactions non-empty`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(body, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
    // Existing reject-mode contract: prepareForStorage returns the input text with rejected:true (the public write
    // path refuses it and does not echo it); only redact-mode output is checked for absence of the later secret.
  }
});

test('R119/NOTE-2: unclosed quoted values allow the other quote type as ordinary text and consume a lone trailing backslash; backslash+space boundary remains disclosed', () => {
  const whole = [
    ['EN double with apostrophe', 'password: "ABCDEFGHIJKLMNOP\'suffix_secret_987', '[REDACTED:credential-assignment]'],
    ['EN single with double quote', 'password: \'ABCDEFGHIJKLMNOP"suffix_secret_987', '[REDACTED:credential-assignment]'],
    ['EN trailing lone backslash', 'password: "ABCDEFGHIJKLMNOPQRSTUVWXYZ\\', '[REDACTED:credential-assignment]'],
    ['CJK double with apostrophe', '密码："abcdefgh\'suffix_secret_987', '[REDACTED:credential-assignment-cjk]'],
    ['CJK single with double quote', "密码：'abcdefgh\"suffix_secret_987", '[REDACTED:credential-assignment-cjk]'],
    ['CJK trailing lone backslash', '密码："abcdefgh\\', '[REDACTED:credential-assignment-cjk]'],
  ];
  for (const [name, body, expected] of whole) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.equal(r.body.includes('suffix_secret_987'), false, `${name} suffix absent`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(prep(body, 'reject').rejected, true, `${name} reject`);
  }
  // Literal backslash+space is deliberately not an escape: the run stops before the backslash; later text remains but
  // the value is flagged and rejected.
  for (const [name, body, expected] of [
    ['EN backslash+space', 'password: "ABCDEFGHIJKLMNOP\\ more text', '[REDACTED:credential-assignment]\\ more text'],
    ['CJK backslash+space', '密码："abcdefgh\\ more text', '[REDACTED:credential-assignment-cjk]\\ more text'],
  ]) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flagged`);
    assert.equal(prep(body, 'reject').rejected, true, `${name} reject`);
  }
  // A closed quoted value may still contain arbitrary prose (including credential-like words) when its closing quote is
  // inside the scan cap and it does not contain a new assignment introducer; punctuation/space/escaped quote kept whole.
  for (const [body, expected] of [
    ['{"password":"ABCDEFGHIJKLMNOPQRSTUV other text"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"}', '{"[REDACTED:credential-assignment]}'],
    ['{"password":"ABCDEFGHIJKLMNOP\\"SUFFIX123456"}', '{"[REDACTED:credential-assignment]}'],
  ]) {
    assert.equal(prep(body).body, expected, `closed value stored: ${body}`);
  }
});

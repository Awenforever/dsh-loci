import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R118 clean title', body }, { secretPolicy: policy });

/**
 * Round 118 (8.6.76) — fixes reviewer-r112's FIX-1 (Medium, security regression) and NOTE-2 on 8.6.75, plus lead
 * differential fuzz finding on the CJK quoted threshold.
 *  FIX-1: an unclosed English quoted value containing literal backslash escapes and ending in an escaped quote
 *         (password: "ABCDEFGHIJKLMNOP\tailmark\") was fully redacted by 8.6.72/8.6.74 (their non-escape-aware closed
 *         branch treated the escaped quote as closing), but 8.6.75's escape-aware closed branch correctly rejected it
 *         and the token-only fallback stopped at the backslash, leaving \tailmark\" in plaintext. 8.6.76 adds an
 *         English opening-quote unclosed branch with a >=16 token-class lookahead and an escape-aware non-space run
 *         (\\[^\s] or [^\s"'\\]) — the whole run is redacted, covering escaped suffixes and plain punctuation suffixes.
 *         Whitespace (including a real TAB/LF) still ends the run; the remaining suffix stays but the value is flagged
 *         and rejected.
 *  NOTE-2: the CJK unclosed branch body is now strictly disjoint (\\[^\s] or [^\s"'\\]), so a literal backslash+space
 *         is not swallowed as an escape (密码："abcdefgh\ SUFFIX123456 leaves \ SUFFIX123456 and flags/rejects).
 *  Lead fuzz + reviewer-r113 FIX-2 correction: CJK quoted lookaheads use >=5 ASCII token-class chars. For the
 *         UNQUOTED-KEY syntax 密码:"short" / 密码:"Basic …", 8.6.72's \S{6,} counted the opening quote, so lowering the
 *         quoted lookahead to >=5 keeps that legacy behavior. For the QUOTED-KEY JSON syntax {"密码":"…"}, 8.6.72 did
 *         not match at all (its CJK regex had no optional closing quote after the keyword; quoted keys arrived in 8.6.73),
 *         so {"密码":"Basic dXNlcjpwYXNzd29yZA=="} and {"密码":"short"} are NEW 8.6.76 coverage, not a restoration of
 *         8.6.72 behavior. Cost: ASCII-leading quoted values after 密码/口令 such as {"密码":"hello world"} are also
 *         redacted whole (documented heuristic trade-off); quoted Chinese prose stays unflagged.
 */
test('R118/FIX-1: English unclosed quoted values with literal backslash escapes / escaped quotes / punctuation are redacted through the whole non-space run', () => {
  const whole = [
    ['literal \\t + trailing escaped quote', String.raw`password: "ABCDEFGHIJKLMNOP\tailmark\"`, 'credential-assignment'],
    ['literal escaped quote + suffix', String.raw`password: "ABCDEFGHIJKLMNOP\"SUFFIX123456`, 'credential-assignment'],
    ['literal \\n + suffix', String.raw`password: "ABCDEFGHIJKLMNOP\nSUFFIX123456`, 'credential-assignment'],
    ['single-quoted escaped apostrophe + suffix', String.raw`password: 'ABCDEFGHIJKLMNOP\'SUFFIX123456`, 'credential-assignment'],
    ['plain punctuation suffix', 'password: "ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ', 'credential-assignment'],
    ['plain token run', 'password: "ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'credential-assignment'],
    ['CJK unclosed literal escaped quote', String.raw`密码："abcdefgh\"SUFFIX`, 'credential-assignment-cjk'],
  ];
  for (const [name, body, redaction] of whole) {
    const r = prep(body);
    assert.equal(r.body, `[REDACTED:${redaction}]`, `${name} stored whole`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.ok(r.redactions.includes(redaction), `${name} redaction name`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(body, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
    for (const needle of ['tailmark', 'SUFFIX123456', 'QRSTUVWXYZ']) {
      assert.equal(r.body.includes(needle), false, `${name} no ${needle} suffix plaintext`);
    }
  }
  // A real whitespace character (TAB/LF/space) ends the non-space run: the value is still flagged/rejected and the
  // prefix is redacted, while text after the whitespace remains (documented boundary).
  for (const [name, body, expected] of [
    ['real TAB ends run', 'password: "ABCDEFGHIJKLMNOP\tmore text', '[REDACTED:credential-assignment]\tmore text'],
    ['literal backslash+space is not an escape', String.raw`password: "ABCDEFGHIJKLMNOP\ more text`, String.raw`[REDACTED:credential-assignment]\ more text`],
    ['space ends run', 'password: "ABCDEFGHIJKLMNOPQRSTUVWXYZ more text', '[REDACTED:credential-assignment] more text'],
  ]) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flagged`);
    assert.equal(prep(body, 'reject').rejected, true, `${name} reject`);
  }
  // CJK NOTE-2: backslash+space is not treated as an escape; the suffix stays but is flagged/rejected.
  const cjk = prep(String.raw`密码："abcdefgh\ SUFFIX123456`);
  assert.equal(cjk.body, String.raw`[REDACTED:credential-assignment-cjk]\ SUFFIX123456`);
  assert.ok(cjk.flags.includes('secret-redacted'));
  assert.equal(prep(String.raw`密码："abcdefgh\ SUFFIX123456`, 'reject').rejected, true);
});

test('R118/CJK quoted threshold: quoted-key JSON values starting with >=5 ASCII token-class chars are detected (Basic scheme / short; new coverage) while quoted Chinese prose remains unflagged', () => {
  for (const [body, expected] of [
    ['{"密码":"Basic dXNlcjpwYXNzd29yZA=="}', '{"[REDACTED:credential-assignment-cjk]}'],
    ['{"口令":"Basic dXNlcjpwYXNzd29yZA=="}', '{"[REDACTED:credential-assignment-cjk]}'],
    ['{"密码":"short"}', '{"[REDACTED:credential-assignment-cjk]}'],
    ['{"令牌":"abc12"}', '{"[REDACTED:credential-assignment-cjk]}'],
  ]) {
    const r = prep(body);
    assert.equal(r.body, expected, `stored: ${body}`);
    assert.ok(r.flags.includes('secret-redacted'), `flag: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject: ${body}`);
  }
  for (const benign of ['{"密码":"请输入至少六位字符"}', '{"口令":"请输入六位以上密码"}', '{"password":"short"}', '{"password":"must be at least 16 characters"}']) {
    const r = prep(benign);
    assert.equal(r.body, benign, `benign unchanged: ${benign}`);
    assert.equal(r.flags.includes('secret-redacted'), false, `benign unflagged: ${benign}`);
  }
});

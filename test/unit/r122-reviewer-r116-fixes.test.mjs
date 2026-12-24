import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R122 clean title', body }, { secretPolicy: policy });
const SECRET = 'S3CR3TQ7W9E2R4T6Y8U0I';

/**
 * Round 122 (8.6.80) — fixes reviewer-r116 FIX-1 (Medium, new regression in 8.6.79).
 *
 * 8.6.79 correctly stopped a closed credential value at a later CJK assignment introducer
 * (`password: "ABCDEF… wifi密码："S3CR3T…"` → two placeholders), but the guard fired on any
 * keyword + separator regardless of what followed. A benign tail inside a single closed value —
 * `password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： note S3CR3TQ7W9E2R4T6Y8U0I"` — therefore aborted the
 * closed branch; the fallback unclosed branch consumed only the first token run and left
 * ` wifi密码： note S3CR3TQ7W9E2R4T6Y8U0I"` in plaintext while still reporting secret-redacted
 * and rejected:false. 8.6.80 makes the guard value-aware: an introducer stops a body only when the
 * text after its separator has a value shape the scanner accepts for that keyword family
 * (English: optional quote + 16 token-class chars, or 16 unquoted; CJK: quote + 5 token-class
 * chars, or a non-quoted run of 6 non-space chars). A plain word such as `note` (4) or the Chinese
 * tails below is not such a value, so the closed value is replaced whole.
 */
test('R122/r116 FIX-1: benign CJK keyword lookalikes inside one closed credential value no longer abort the closed match or leak the tail (294-case matrix)', () => {
  const cjkKeywords = ['密码', '口令', '密钥', '秘钥', '令牌', '私钥', '访问令牌'];
  const prefixes = ['wifi', 'ab', 'x', '1a', '_a', '_', '\\x'];
  const tails = [`note ${SECRET}`, `中文便签 ${SECRET}`, `请检查 ${SECRET}`];
  let count = 0;
  for (const outerQuote of ['"', "'"]) {
    for (const kw of cjkKeywords) {
      for (const prefix of prefixes) {
        for (const tail of tails) {
          const body = `password: ${outerQuote}ABCDEFGHIJKLMNOPQRSTUV ${prefix}${kw}：${tail}${outerQuote}`;
          const r = prep(body);
          assert.equal(r.body, '[REDACTED:credential-assignment]', `whole stored: ${body}`);
          assert.equal(r.body.includes(SECRET), false, `secret absent: ${body}`);
          assert.deepEqual(r.redactions, ['credential-assignment'], `redactions: ${body}`);
          assert.deepEqual(r.flags, ['secret-redacted'], `flags: ${body}`);
          assert.equal(r.rejected, false, `redact rejected: ${body}`);
          const rj = prep(body, 'reject');
          assert.equal(rj.rejected, true, `reject rejected: ${body}`);
          assert.ok(rj.flags.includes('secret-redacted'), `reject flag: ${body}`);
          count += 1;
        }
      }
    }
  }
  assert.equal(count, 294, 'matrix size');
});

test('R122/r116 FIX-1 named shapes: non-token tails (short ASCII word, Chinese prose, no-space, JSON, escape, CJK outer, single-quoted outer) are redacted whole', () => {
  const cases = [
    `password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"`,
    `password: "ABCDEFGHIJKLMNOPQRSTUVwifi密码： note ${SECRET}"`,
    `{"password":"ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"}`,
    `密码："abcdefgh wifi密码： note ${SECRET}"`,
    `password: "ABCDEFGHIJKLMNOPQRSTUV \\x密码： note ${SECRET}"`,
    `password: 'ABCDEFGHIJKLMNOPQRSTUV 口令： 中文便签 ${SECRET}'`,
    'password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： this is only benign trailing prose"',
    'password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： 请检查后重试"',
  ];
  for (const body of cases) {
    const r = prep(body);
    assert.equal(r.body.includes(SECRET), false, `secret absent: ${body}`);
    assert.equal(r.body.includes('wifi密码： note'), false, `lookalike tail consumed: ${body}`);
    assert.ok(r.body.includes('[REDACTED:credential-assignment'), `placeholder present: ${body}`);
    assert.ok(r.flags.includes('secret-redacted'), `flag: ${body}`);
    assert.equal(r.rejected, false, `redact rejected: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject rejected: ${body}`);
  }
  // Exact whole-value shape for the JSON-wrapped and plain cases.
  assert.equal(prep(`{"password":"ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"}`).body, '{"[REDACTED:credential-assignment]}');
  assert.equal(prep(`password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"`).body, '[REDACTED:credential-assignment]');
});

test('R122 guard stays value-aware: real later assignments are still separated and redacted (quoted/unquoted, EN/CJK), while 8.6.79 targets remain fixed', () => {
  const twoPlaceholders = [
    ['password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] wifi[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['密码："abcdefgh x密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment-cjk] x[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['password: "ABCDEFGHIJKLMNOPQRSTUV \\x密码："S3CR3T-VALUE_9876543210"', '[REDACTED:credential-assignment] \\x[REDACTED:credential-assignment-cjk]', 'S3CR3T-VALUE_9876543210'],
    ['password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码："S3CR3TQ7W9E2R4T6Y8U0I"', '[REDACTED:credential-assignment] wifi[REDACTED:credential-assignment-cjk]', SECRET],
    ['password: "ABCDEFGHIJKLMNOPQRSTUV password: "S3CR3TQ7W9E2R4T6Y8U0I"', '[REDACTED:credential-assignment] [REDACTED:credential-assignment]', SECRET],
    ["password: 'ABCDEFGHIJKLMNOPQRSTUV password: 'S3CR3TQ7W9E2R4T6Y8U0I'", '[REDACTED:credential-assignment] [REDACTED:credential-assignment]', SECRET],
  ];
  for (const [body, expected, secret] of twoPlaceholders) {
    const r = prep(body);
    assert.equal(r.body, expected, `stored: ${body}`);
    assert.equal(r.body.includes(secret), false, `secret absent: ${body}`);
    assert.equal(r.flags.includes('secret-redacted'), true, `flag: ${body}`);
    assert.equal(r.rejected, false, `redact rejected: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject: ${body}`);
  }
  // Unquoted later assignments (value = a 6+ non-space CJK run or a 16+ token-class English run) are real values the
  // value-aware guard still recognises, so both the outer prefix and the later assignment are replaced.
  for (const [body, expected] of [
    [`password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码：${SECRET}"`, '[REDACTED:credential-assignment] wifi[REDACTED:credential-assignment-cjk]'],
    [`password: "ABCDEFGHIJKLMNOPQRSTUV password: ${SECRET}"`, '[REDACTED:credential-assignment] [REDACTED:credential-assignment]'],
  ]) {
    const r = prep(body);
    assert.equal(r.body, expected, `two placeholders: ${body}`);
    assert.equal(r.body.includes(SECRET), false, `secret absent: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject: ${body}`);
  }
  // R120/R121 boundaries stay intact.
  assert.equal(prep('password: "ABCDEFGHIJKLMNOPQRSTUV \\password: "S3CR3T-VALUE_9876543210"').body, '[REDACTED:credential-assignment] \\[REDACTED:credential-assignment]');
  assert.equal(prep('password: "ABCDEFGHIJKLMNOPQRSTUV\'password: "S3CR3T-VALUE_9876543210"').body, '[REDACTED:credential-assignment][REDACTED:credential-assignment]');
  assert.equal(prep('{"password":"ABCDEFGHIJKLMNOPQRSTUV mypassword: hello"}').body, '{"[REDACTED:credential-assignment]}');
  assert.equal(prep('{"password":"must be at least 16 characters"}').body, '{"password":"must be at least 16 characters"}');
});

test('R122 field paths: the FIX-1 shape is redacted in title, body, quote, sourceRef/ref, tags and entity name/kind', () => {
  const shape = `password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"`;
  const fields = {
    title: { title: shape, body: 'clean body' },
    body: { title: 'clean title', body: shape },
    quote: { title: 'clean title', body: 'clean body', evidence: { quote: shape } },
    sourceRef: { title: 'clean title', body: 'clean body', sourceRef: shape },
    ref: { title: 'clean title', body: 'clean body', evidence: { ref: shape } },
    tag: { title: 'clean title', body: 'clean body', tags: [shape] },
    entityName: { title: 'clean title', body: 'clean body', entities: [{ name: shape, kind: 'person' }] },
    entityKind: { title: 'clean title', body: 'clean body', entities: [{ name: 'Alice', kind: shape }] },
  };
  for (const [name, input] of Object.entries(fields)) {
    const r = prepareForStorage(input, { secretPolicy: 'redact' });
    const visible = [r.title, r.body, r.evidence?.quote, r.evidence?.ref, ...(r.tags ?? []), ...r.entities.flatMap((e) => [e.name, e.kind])].filter((v) => typeof v === 'string').join('\n');
    assert.equal(visible.includes(SECRET), false, `${name}: secret absent in redact output`);
    assert.ok(r.flags.includes('secret-redacted'), `${name}: secret-redacted flag`);
    assert.equal(r.rejected, false, `${name}: redact rejected`);
    assert.equal(prepareForStorage(input, { secretPolicy: 'reject' }).rejected, true, `${name}: reject rejected`);
  }
});

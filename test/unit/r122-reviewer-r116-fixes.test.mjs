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
  // 8.6.80 NOTE (reviewer-r117 NOTE-4): every named shape has an exact expected stored value (not just "contains a
  // placeholder"). Seven are one whole placeholder; the Chinese-prose-only tail `请检查后重试` is six non-space
  // characters, i.e. a valid UNQUOTED CJK value shape, so the value-aware guard separates it into prefix + CJK
  // placeholder with no tail left — also safe, and asserted exactly.
  const cases = [
    [`password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"`, '[REDACTED:credential-assignment]'],
    [`password: "ABCDEFGHIJKLMNOPQRSTUVwifi密码： note ${SECRET}"`, '[REDACTED:credential-assignment]'],
    [`{"password":"ABCDEFGHIJKLMNOPQRSTUV wifi密码： note ${SECRET}"}`, '{"[REDACTED:credential-assignment]}'],
    [`密码："abcdefgh wifi密码： note ${SECRET}"`, '[REDACTED:credential-assignment-cjk]'],
    [`password: "ABCDEFGHIJKLMNOPQRSTUV \\x密码： note ${SECRET}"`, '[REDACTED:credential-assignment]'],
    [`password: 'ABCDEFGHIJKLMNOPQRSTUV 口令： 中文便签 ${SECRET}'`, '[REDACTED:credential-assignment]'],
    ['password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： this is only benign trailing prose"', '[REDACTED:credential-assignment]'],
    ['password: "ABCDEFGHIJKLMNOPQRSTUV wifi密码： 请检查后重试"', '[REDACTED:credential-assignment] wifi[REDACTED:credential-assignment-cjk]'],
  ];
  for (const [body, expected] of cases) {
    const r = prep(body);
    assert.equal(r.body, expected, `exact stored output: ${body}`);
    assert.equal(r.body.includes(SECRET), false, `secret absent: ${body}`);
    assert.equal(r.body.includes('wifi密码： note'), false, `lookalike tail consumed: ${body}`);
    assert.equal(r.body.includes('请检查'), false, `CJK tail consumed: ${body}`);
    assert.ok(r.flags.includes('secret-redacted'), `flag: ${body}`);
    assert.equal(r.rejected, false, `redact rejected: ${body}`);
    assert.equal(prep(body, 'reject').rejected, true, `reject rejected: ${body}`);
  }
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
  // 8.6.80 NOTE (reviewer-r117 NOTE-2/NOTE-4): "full secret absent" alone is weak where a field has a length cap
  // shorter than the placeholder + value. Assert the exact stored value for fields that are not truncated, and the
  // exact capped shape for the two that are (pre-existing behaviour in 8.6.72–8.6.80, Z.117 F ⑰ / Z.119 F ④; not
  // introduced by 8.6.80): a tag is capped at 48 chars and an entity name at 64 chars, so after the whole-value
  // placeholder a short prefix of the token can remain in the truncated tail until the cap cuts it.
  assert.equal(prepareForStorage(fields.title, { secretPolicy: 'redact' }).title, '[REDACTED:credential-assignment]', 'title exact whole placeholder');
  assert.equal(prepareForStorage(fields.body, { secretPolicy: 'redact' }).body, '[REDACTED:credential-assignment]', 'body exact whole placeholder');
  assert.equal(prepareForStorage(fields.quote, { secretPolicy: 'redact' }).evidence.quote, '[REDACTED:credential-assignment]', 'quote exact whole placeholder');
  assert.equal(prepareForStorage(fields.entityKind, { secretPolicy: 'redact' }).entities[0].kind, '[REDACTED:credential-assignment]', 'entity kind exact whole placeholder');
  for (const name of ['sourceRef', 'ref']) {
    const r = prepareForStorage(fields[name], { secretPolicy: 'redact' });
    assert.equal(r.evidence.ref, undefined, `${name}: citation removed when it carries a secret`);
    assert.deepEqual(r.evidence.redacted, ['credential-assignment'], `${name}: evidence.redacted records the hit`);
  }
  const tagOut = prepareForStorage(fields.tag, { secretPolicy: 'redact' }).tags[0];
  assert.ok(tagOut.length <= 48, `tag cap 48: ${tagOut.length}`);
  assert.equal(tagOut, '[REDACTED:credential-assignment] wifi密码： note …', 'tag: capped tail after the whole-value placeholder (48-char cap)');
  assert.equal(tagOut.includes(SECRET), false, 'tag: full secret absent');
  const nameOut = prepareForStorage(fields.entityName, { secretPolicy: 'redact' }).entities[0].name;
  assert.ok(nameOut.length <= 64, `entity name cap 64: ${nameOut.length}`);
  assert.equal(nameOut, '[REDACTED:credential-assignment] wifi密码： note S3CR3TQ7W9E2R4T6…', 'entity name: capped tail keeps the first 15 token chars (64-char cap, pre-existing)');
  assert.equal(nameOut.includes(SECRET), false, 'entity name: full secret absent');
});

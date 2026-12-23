import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R117 clean title', body: 'R117 clean body', ...input }, { secretPolicy: policy });
const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;

/**
 * Round 117 (8.6.75) — fixes reviewer-r111's FIX-2/FIX-3/FIX-4/FIX-5 and NOTE-3 on the 8.6.73/8.6.74 regexes:
 *  FIX-2 (Medium, security): the CJK unquoted branch excluded quotes, so 密码：abcdef"ghijkl / 密码：abcdef'ghijkl
 *         was redacted only through the quote (suffix plaintext). Unquoted branch is now (?!["'])\S{6,}; values that
 *         START with a quote still go through the quoted branches (Chinese prose after a quote stays unflagged).
 *  FIX-3 (Medium, security): JSON/JSON5 escaped closing quotes (\" / \') truncated the quoted-value match and left
 *         the suffix. Closed-quote branches now consume disjoint escape-aware bodies (?:\\.|[^"\\\r\n])*" etc.
 *  FIX-4 (Medium, perf): overlapping {16,}/[^"]* caused backtracking on long unclosed token runs (8.6.73/8.6.74
 *         ~116–233 ms for 8 KB). The prefix is now checked once by a lookahead and the body consumes deterministically
 *         (~17 ms for the same 8 KB unclosed shape on this environment; see Z.113 C).
 *  FIX-1/8.6.74: unclosed/truncated quoted values (tags 48-char cap, title/quote/body caps, actual LF) are covered
 *         here explicitly by field; kind under reject is asserted directly (earlier R115 docs overclaimed it).
 */
test('R117/FIX-2 + FIX-3: CJK unquoted values with embedded quotes are consumed whole; escaped closing quotes no longer truncate quoted values', () => {
  const cases = [
    ['CJK unquoted embedded double quote', '密码：abcdef"ghijkl', '[REDACTED:credential-assignment-cjk]', 'credential-assignment-cjk'],
    ['CJK unquoted embedded apostrophe', "密码：abcdef'ghijkl", '[REDACTED:credential-assignment-cjk]', 'credential-assignment-cjk'],
    ['CJK unquoted ASCII still whole', '密码：abcdefghijklmn', '[REDACTED:credential-assignment-cjk]', 'credential-assignment-cjk'],
    ['JSON double-quoted escaped double quote', '{"password":"ABCDEFGHIJKLMNOP\\"SUFFIX123456"}', '{"[REDACTED:credential-assignment]}', 'credential-assignment'],
    ['JSON5 single-quoted escaped apostrophe', "{'password':'ABCDEFGHIJKLMNOP\\'SUFFIX123456'}", "{'[REDACTED:credential-assignment]}", 'credential-assignment'],
    ['JSON double-quoted unicode escape', '{"password":"ABCDEFGHIJKLMNOP\\u0051RSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}', 'credential-assignment'],
    ['CJK quoted escaped double quote', '{"密码":"abcdefgh\\"ijkl"}', '{"[REDACTED:credential-assignment-cjk]}', 'credential-assignment-cjk'],
    ['CJK quoted Basic scheme (5 ASCII token-class prefix)', '{"密码":"Basic dXNlcjpwYXNzd29yZA=="}', '{"[REDACTED:credential-assignment-cjk]}', 'credential-assignment-cjk'],
  ];
  for (const [name, body, expected, redaction] of cases) {
    const r = prep({ body });
    assert.equal(r.body, expected, `${name} stored`);
    assert.equal(r.body.includes('SUFFIX123456'), false, `${name} no suffix plaintext`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.ok(r.redactions.includes(redaction), `${name} redaction name`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep({ body }, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  // Quoted Chinese prose is still not flagged (quoted branches require an ASCII token-class prefix; unquoted branch
  // refuses a value that starts with a quote).
  for (const benign of ['{"密码":"请输入至少六位字符"}', '{"口令":"请输入六位以上密码"}', '{"password":"must be at least 16 characters"}', '{"password":"short"}', '{"password":"short\\"quote"}']) {
    const r = prep({ body: benign });
    assert.equal(r.body, benign, `benign unchanged: ${benign}`);
    assert.equal(r.flags.includes('secret-redacted'), false, `benign unflagged: ${benign}`);
    assert.equal(prep({ body: benign }, 'reject').rejected, false, `benign reject false: ${benign}`);
  }
});

test('R117/FIX-1 boundary: quoted credentials truncated by tags(48)/title(200)/quote(1000)/body(8192) caps or containing a real LF are still flagged, rejected and prefix-redacted (jsonOver48 is 50 chars; tags cleanTag truncates it to 48 and drops the closing quote)', () => {
  const jsonOver48 = '{"password":"ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"}';
  const tagOnly = prep({ tags: [jsonOver48] });
  assert.ok(tagOnly.flags.includes('secret-redacted'), 'tags-only flagged');
  assert.ok(tagOnly.tags[0].includes('[REDACTED:credential-assignment]'), 'tags-only prefix redacted');
  assert.equal(tagOnly.tags[0].includes('ABCDEFGHIJKLMNOP'), false, 'tags-only raw prefix gone');
  assert.equal(prep({ tags: [jsonOver48] }, 'reject').rejected, true, 'tags-only reject');

  const titleSecret = '{"password":"ABCDEFGHIJKLMNOP' + 'A'.repeat(180) + '"}';
  assert.ok(titleSecret.length > 200, 'title secret longer than title cap');
  const titleR = prep({ title: titleSecret });
  assert.ok(titleR.flags.includes('secret-redacted'), 'title-over-cap flagged');
  assert.ok(titleR.title.includes('[REDACTED:credential-assignment]'), 'title-over-cap prefix redacted');
  assert.equal(titleR.title.includes('ABCDEFGHIJKLMNOP'), false, 'title-over-cap raw prefix gone');
  assert.equal(prep({ title: titleSecret }, 'reject').rejected, true, 'title-over-cap reject');

  const quoteSecret = '{"password":"ABCDEFGHIJKLMNOP' + 'A'.repeat(1000) + '"}';
  const quoteR = prep({ evidence: { quote: quoteSecret } });
  assert.ok(quoteR.flags.includes('secret-redacted'), 'quote-over-cap flagged');
  assert.ok(quoteR.evidence.quote.includes('[REDACTED:credential-assignment]'), 'quote-over-cap prefix redacted');
  assert.equal(prep({ evidence: { quote: quoteSecret } }, 'reject').rejected, true, 'quote-over-cap reject');

  const bodySecret = '{"password":"ABCDEFGHIJKLMNOP' + 'A'.repeat(110000) + '"}';
  const bodyR = prep({ body: bodySecret });
  assert.ok(bodyR.flags.includes('secret-redacted'), 'body-over-cap flagged');
  assert.ok(bodyR.body.includes('[REDACTED:credential-assignment]'), 'body-over-cap prefix redacted');
  assert.equal(bodyR.body.includes('ABCDEFGHIJKLMNOP'), false, 'body-over-cap raw prefix gone');
  assert.ok(bodyR.body.length <= 8192, 'body stays within cap');
  assert.equal(prep({ body: bodySecret }, 'reject').rejected, true, 'body-over-cap reject');

  const multiline = '{"password":"ABCDEFGHIJKLMNOP\nQRSTUVWXYZ"}';
  const ml = prep({ body: multiline });
  assert.ok(ml.flags.includes('secret-redacted'), 'LF multiline flagged');
  assert.ok(ml.body.startsWith('{"[REDACTED:credential-assignment]'), 'LF multiline prefix redacted');
  assert.equal(ml.body.includes('ABCDEFGHIJKLMNOP\n'), false, 'LF multiline raw prefix gone');
  assert.equal(prep({ body: multiline }, 'reject').rejected, true, 'LF multiline reject');
});

test('R117/NOTE-3 + kind under reject: entity kind is explicitly asserted redacted under reject and via store.write; 8KB unclosed token shape stays bounded', (t) => {
  const secretKind = '{"password":"ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"}';
  const input = { title: 'R117 kind reject', body: 'clean body', entities: [{ name: 'Thing', kind: secretKind }] };
  const rj = prepareForStorage(input, { secretPolicy: 'reject' });
  assert.equal(rj.rejected, true, 'kind under reject rejects');
  assert.ok(rj.flags.includes('secret-redacted'), 'kind under reject flag');
  assert.ok(rj.redactions.includes('credential-assignment'), 'kind under reject redaction name');
  assert.equal(rj.entities[0].kind.includes('ABCDEFGHIJKLMNOP'), false, 'kind under reject has no raw prefix');
  assert.ok(rj.entities[0].kind.includes('[REDACTED:credential-assignment]'), 'kind under reject is a placeholder');
  // store.write under a reject-policy store refuses before storing.
  const rejectStore = openTestStore(t, { secretPolicy: 'reject' });
  const rejectFields = workspaceFields(rejectStore.scopes);
  assert.throws(() => rejectStore.store.write({ ...rejectFields, class: 'episode', ...input }), /reject|secret/i);
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const written = store.write({ ...fields, class: 'episode', ...input }).entry;
  assert.ok(written.flags.includes('secret-redacted'));
  assert.equal(written.entities[0].kind.includes('ABCDEFGHIJKLMNOP'), false);
  assert.ok(written.entities[0].kind.includes('[REDACTED:credential-assignment]'));

  // 8 KB unclosed token run: gross-regression guard for reviewer-r111 FIX-4 (8.6.73/8.6.74 ~116–233 ms; 8.6.75 ~17 ms
  // here). Bound is deliberately loose so it never flakes under parallel full-suite runs.
  const t0 = performance.now();
  const slowShape = prep({ body: 'password: "' + 'A'.repeat(8170) });
  const ms = performance.now() - t0;
  assert.ok(slowShape.flags.includes('secret-redacted'), '8KB unclosed token flagged');
  assert.equal(slowShape.body.includes('AAAAAAAA'), false, '8KB unclosed token redacted');
  assert.ok(ms < 2000 * perfScale, `8KB unclosed token shape took ${ms.toFixed(1)} ms (limit ${2000 * perfScale} ms)`);
});

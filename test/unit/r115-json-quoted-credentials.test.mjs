import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const prep = (body, policy = 'redact') => prepareForStorage({ title: 'R115 clean title', body }, { secretPolicy: policy });

/**
 * Round 115 (8.6.73) — closes the JSON quoted-credential residuals recorded as reviewer-r109 NOTE-1/NOTE-2 (Z.108 F):
 *  - credential-assignment quoted values that start with >=16 token-class chars may continue with ANY characters up to
 *    their closing quote (punctuation, spaces, escapes), so the whole value is replaced and no suffix stays plaintext.
 *  - credential-assignment-cjk accepts quoted keys ({"密码":"…"}, {'口令': '…'}); Chinese prose values (not starting
 *    with >=6 ASCII token-class chars) are not flagged.
 *  - basic-auth-header accepts JSON/JSON5 quoted keys and quoted scheme values ({"Authorization":"Basic …"}).
 *  - NOTE-2 residual is unchanged and documented: output shape is text-level {"[REDACTED:name]} (not valid JSON for
 *    key+value matches); Bearer inside a quoted value remains valid JSON.
 */
test('R115/JSON quoted credential values: punctuation, spaces, escapes and folding blocks are fully replaced with no suffix leak', () => {
  const cases = [
    ['punctuation suffix', '{"password":"ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"}', '{"[REDACTED:credential-assignment]}', 'QRSTUVWXYZ012345'],
    ['space in value', '{"password":"ABCDEFGHIJKLMNOP QRSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}', ' QRSTUVWXYZ'],
    ['escape in value', '{"password":"ABCDEFGHIJKLMNOP\\u0051RSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}', 'RSTUVWXYZ'],
    ['single quoted JSON5 punctuation', "{'access_token': 'ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ'}", "{'[REDACTED:credential-assignment]}", 'QRSTUVWXYZ'],
    ['plain quoted YAML', 'password: "ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ"', '[REDACTED:credential-assignment]', 'QRSTUVWXYZ'],
    ['placeholder block inside quoted value', '{"api_key":"ABCDEFGHIJKLMNOP[REDACTED:]QRSTUVWXYZ"}', '{"[REDACTED:credential-assignment]}', 'QRSTUVWXYZ'],
  ];
  for (const [name, body, expected, secretTail] of cases) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.equal(r.body.includes(secretTail), false, `${name} suffix removed`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.ok(r.redactions.includes('credential-assignment'), `${name} redaction name`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(body, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  // Existing unquoted behavior is unchanged.
  const plain = prep('password: ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  assert.equal(plain.body, '[REDACTED:credential-assignment]');
  const json = prep('{"password":"ABCDEFGHIJKLMNOPQRSTUVWXYZ"}');
  assert.equal(json.body, '{"[REDACTED:credential-assignment]}');
});

test('R115/CJK quoted keys and JSON Authorization: quoted keys are detected; Chinese prose values and benign docs are not flagged', () => {
  const cjk = [
    ['double-quoted 密码', '{"密码":"abcdefghijklmn"}', '{"[REDACTED:credential-assignment-cjk]}', 'credential-assignment-cjk'],
    ['quoted with space after prefix', '{"密码":"abcdefghijkl mnop"}', '{"[REDACTED:credential-assignment-cjk]}', 'credential-assignment-cjk'],
    ['quoted with symbols', '{"密码":"abc123XYZ+/=="}', '{"[REDACTED:credential-assignment-cjk]}', 'credential-assignment-cjk'],
    ['single-quoted 口令', "{'口令': 'abcdefghijklmn'}", "{'[REDACTED:credential-assignment-cjk]}", 'credential-assignment-cjk'],
  ];
  for (const [name, body, expected, redaction] of cjk) {
    const r = prep(body);
    assert.equal(r.body, expected, `${name} stored`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.ok(r.redactions.includes(redaction), `${name} redaction name`);
    assert.equal(prep(body, 'reject').rejected, true, `${name} reject`);
  }
  const unquotedCjk = prep('密码：abcdefghijklmn');
  assert.equal(unquotedCjk.body, '[REDACTED:credential-assignment-cjk]');

  const auth = prep('{"Authorization":"Basic dXNlcjpwYXNzd29yZA=="}');
  assert.equal(auth.body, '{"[REDACTED:basic-auth-header]}');
  assert.ok(auth.flags.includes('secret-redacted'));
  assert.ok(auth.redactions.includes('basic-auth-header'));
  assert.equal(prep('{"Authorization":"Basic dXNlcjpwYXNzd29yZA=="}', 'reject').rejected, true);
  const authPlain = prep('Authorization: Basic dXNlcjpwYXNzd29yZA==');
  assert.equal(authPlain.body, '[REDACTED:basic-auth-header]');
  const bearer = prep('{"Authorization":"Bearer abcdefghijklmnopqrstuvwxyz"}');
  assert.equal(bearer.body, '{"Authorization":"[REDACTED:bearer]"}');
  assert.deepEqual(JSON.parse(bearer.body), { Authorization: '[REDACTED:bearer]' });

  // Benign quoted values / prose documentation are not flagged.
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

test('R115/kind + fields: quoted JSON credentials also work through entity kind (always redacted, including under reject) and persist through store.write', async (t) => {
  const { openTestStore, workspaceFields } = await import('../helpers.mjs');
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const secretKind = '{"password":"ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"}';
  const r = prep(secretKind, 'reject');
  assert.ok(r.flags.includes('secret-redacted'));
  assert.equal(r.rejected, true);
  // entities[].kind is scanned in redact mode even under reject (existing contract): direct assertion added in 8.6.75.
  const input = { title: 'R115 json kind', body: 'clean body', entities: [{ name: 'Thing', kind: secretKind }] };
  const { prepareForStorage } = await import('../../src/host/inject/sanitize.js');
  const pk = prepareForStorage(input, { secretPolicy: 'redact' });
  assert.equal(pk.rejected, false);
  assert.ok(pk.flags.includes('secret-redacted'));
  assert.equal(pk.entities[0].kind.includes('QRSTUVWXYZ'), false);
  const kr = prepareForStorage(input, { secretPolicy: 'reject' });
  assert.equal(kr.rejected, true, 'kind under reject rejects');
  assert.ok(kr.flags.includes('secret-redacted'), 'kind under reject flag');
  assert.equal(kr.entities[0].kind.includes('QRSTUVWXYZ'), false, 'kind under reject has no raw tail');
  assert.ok(kr.entities[0].kind.includes('[REDACTED:credential-assignment]'), 'kind under reject is placeholder');
  const written = store.write({ ...fields, class: 'episode', ...input }).entry;
  assert.equal(written.entities[0].kind.includes('QRSTUVWXYZ'), false);
  assert.ok(written.flags.includes('secret-redacted'));
  const stored = store.get(written.id).entry;
  assert.equal(stored.entities[0].kind, written.entities[0].kind);
  assert.equal(stored.entities[0].kind.includes('QRSTUVWXYZ'), false);
});

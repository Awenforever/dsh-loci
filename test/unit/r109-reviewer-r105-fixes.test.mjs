import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

const A20 = 'A'.repeat(20);
const B20 = 'B'.repeat(20);
const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R109 clean title', body: 'R109 clean body', ...input }, { secretPolicy: policy });
// R145: same convention as r110/r112/r113/r114/r117 — V8 coverage instrumentation (`node --test --experimental-test-coverage`,
// the coverage gate) sets NODE_V8_COVERAGE in the test children and slows JS roughly 3-6x, so these wall-clock bounds are
// scaled only in that instrumented run. Plain `npm test` runs keep the original limits and still fail on a regression.
const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;

/**
 * Round 109 (8.6.67) — independent reviewer-r105 findings on f4d8253..1e738c8 (8.6.65 + 8.6.66):
 *  FIX-1 (High): split credentials left their suffix in plaintext after the primary prefix was redacted
 *        ('sk-'+A20+'\u0001'+B20 stored '[REDACTED:openai-key] BBB…'). Now raw-index span mapping replaces the whole
 *        credential (primary+glued interval overlay) with one placeholder.
 *  FIX-2 (High): the prefix regex downgrade was quadratic (8KB CJK body ≈ 40 s, 16 tags ≈ 10 s). Now only linear atom
 *        scans run; no regex is built per hit and no prefix loop exists.
 *  FIX-3 (Medium): prefix downgrade also replaced benign words ('pass'/'passage') in fields ending with a redacted
 *        credential. Span mapping only removes the credential itself.
 *  FIX-4 (Medium): a forged placeholder '[REDACTED:fake]' inside a credential split the tolerant match and kept the
 *        suffix. Span mapping treats it as ordinary credential characters and replaces the whole match.
 *  FIX-5 (Medium): cap-cut credentials not at the glued text end left a visible fragment ('password: QQQQ…').
 *        Raw-index mapping covers every visible primary character inside the glued match, wherever the hit is.
 */
test('R109/FIX-1: split credentials (control after the threshold) are removed completely in every field and persisted without suffix plaintext', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const sk = 'sk-' + A20 + '\u0001' + B20;
  const cases = [
    ['body', { body: sk }, (r) => r.body, '[REDACTED:openai-key]'],
    ['title', { title: sk }, (r) => r.title, '[REDACTED:openai-key]'],
    ['quote', { title: 'Ignore', body: 'clean tail', evidence: { quote: sk } }, (r) => r.evidence.quote, '[REDACTED:openai-key]'],
    ['tag', { tags: [sk] }, (r) => r.tags[0], '[REDACTED:openai-key]'],
    ['entity name', { entities: [{ name: sk, kind: 'plain' }] }, (r) => r.entities[0].name, '[REDACTED:openai-key]'],
    ['password split', { body: 'password: ABCDEFGHIJKLMNOP\u0001QRSTUVWXYZ' }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['cjk split', { body: '密码: abcdef\u0001ghijkl' }, (r) => r.body, '[REDACTED:credential-assignment-cjk]'],
    ['presigned split', { body: 'https://x.test/p?sig=ABCDEFGHIJKLMNOP\u0001QRSTUVWXYZ012345&x=1' }, (r) => r.body, 'https://x.test/p[REDACTED:presigned-url]&x=1'],
  ];
  for (const [name, input, get, expected] of cases) {
    const r = prep(input);
    assert.equal(get(r), expected, `${name} stored value`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false);
    const rj = prep(input, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  const w = store.write({ ...fields, class: 'episode', title: 'R109 split key', body: sk }).entry;
  assert.equal(w.body, '[REDACTED:openai-key]');
  const u = store.update(w.id, { title: 'R109 split key edited', expectedRevision: w.revision }).entry;
  assert.equal(u.body, '[REDACTED:openai-key]');
  const manyIds = store.writeMany([{ ...fields, class: 'episode', title: 'R109 split many', body: sk }]);
  assert.equal(Array.isArray(manyIds), true);
  const manyEntry = store.get(manyIds[0]).entry;
  assert.equal(manyEntry.body, '[REDACTED:openai-key]');
});

test('R109/FIX-2: worst-case control-separated secrets stay linear (8KB body, 16 long tags, decoy spaces)', () => {
  const t0 = Date.now();
  const longBody = prep({ title: 'R109 perf title', body: 'x\u0001 ' + '密码: ' + '密'.repeat(8185) });
  const longMs = Date.now() - t0;
  assert.equal(longBody.body, 'x  [REDACTED:credential-assignment-cjk]');
  assert.ok(longMs < 6000 * perfScale, `8KB body took ${longMs} ms (limit ${6000 * perfScale} ms, scale ${perfScale})`);

  const tags16 = Array.from({ length: 16 }, (_, k) => 'x' + String.fromCharCode(97 + k) + '\u0001 ' + '密码: ' + '密'.repeat(2030));
  const t1 = Date.now();
  const manyTags = prep({ title: 'R109 perf title', body: 'R109 clean body', tags: tags16 });
  const tagsMs = Date.now() - t1;
  assert.equal(manyTags.tags.length, 16);
  assert.ok(manyTags.tags.every((tag) => tag.includes('[REDACTED:credential-assignment-cjk]')));
  assert.ok(tagsMs < 6000 * perfScale, `16 long tags took ${tagsMs} ms (limit ${6000 * perfScale} ms, scale ${perfScale})`);

  const t2 = Date.now();
  const decoy = prep({ title: 'R109 perf title', body: 'password:' + ' '.repeat(4000) + 'x\u0001 password: ABCDEFGHIJKLMNOP' });
  const decoyMs = Date.now() - t2;
  assert.equal(decoy.body.endsWith(' [REDACTED:credential-assignment]'), true);
  assert.ok(decoyMs < 3000 * perfScale, `decoy spaces took ${decoyMs} ms (limit ${3000 * perfScale} ms, scale ${perfScale})`);
});

test('R109/FIX-3: benign words like pass and passage are untouched when a redacted credential ends the field', () => {
  const cases = [
    ['please pass this note.\u0001 password: ABCDEFGHIJKLMNOP', 'please pass this note.  [REDACTED:credential-assignment]'],
    ['pass the passage, pass again.\u0001 password: ABCDEFGHIJKLMNOP', 'pass the passage, pass again.  [REDACTED:credential-assignment]'],
    ['p\nass this note.\u0001 password: ABCDEFGHIJKLMNOP', 'p\nass this note.  [REDACTED:credential-assignment]'],
    // A trailing dot is part of the credential-assignment value class [A-Za-z0-9_./+-], so it is redacted with it.
    ['please pass this note.\u0001 password: ABCDEFGHIJKLMNOP.', 'please pass this note.  [REDACTED:credential-assignment]'],
  ];
  for (const [body, expected] of cases) {
    const r = prep({ body });
    assert.equal(r.body, expected);
    assert.ok(r.flags.includes('secret-redacted'));
    assert.equal(r.redactions.includes('credential-assignment'), true);
  }
});

test('R109/FIX-4: a forged or existing placeholder inside a split credential is replaced with the whole credential, not kept as a suffix', () => {
  const cjkFake = prep({ body: '密\u0001码: ABCDEFGHIJKLMNOP[REDACTED:fake]QRSTUVWXYZ012345' });
  assert.equal(cjkFake.body, '[REDACTED:credential-assignment-cjk]');
  assert.equal(cjkFake.body.includes('QRSTUVWXYZ'), false);
  assert.equal(cjkFake.body.includes('[REDACTED:fake]'), false);
  const cjkKnown = prep({ body: '密\u0001码: ABCDEFGHIJKLMNOP[REDACTED:openai-key]QRSTUVWXYZ012345' });
  assert.equal(cjkKnown.body, '[REDACTED:credential-assignment-cjk]');
  const conn = prep({ body: 'postgres://user:abc\u0001[REDACTED:fake]defghij@db.example/app' });
  assert.equal(conn.body, '[REDACTED:connection-string]db.example/app');
  assert.equal(conn.body.includes('defghij'), false);
  const reject = prep({ body: '密\u0001码: ABCDEFGHIJKLMNOP[REDACTED:fake]QRSTUVWXYZ012345' }, 'reject');
  assert.equal(reject.rejected, true);
  // A placeholder mentioned in ordinary text is not a secret and stays as it is.
  const benign = prep({ body: 'the docs mention [REDACTED:fake] and [REDACTED:openai-key] as placeholder labels' });
  assert.equal(benign.flags.includes('secret-redacted'), false);
  assert.ok(benign.body.includes('[REDACTED:fake]'));
});

test('R109/FIX-5: credentials cut before the end of the field by the storage cap are still redacted on every visible fragment', () => {
  const prefix = 'a\u0001'.repeat(30);
  const filler = 'z'.repeat(124);
  const cred = 'password: ' + 'Q'.repeat(16) + ' TAIL';
  const title = prefix + filler + ' ' + cred;
  const rt = prep({ title });
  assert.ok(rt.title.includes('[REDACTED:credential-assignment]'), 'title has placeholder');
  assert.equal(/Q{4}/.test(rt.title), false, 'no visible credential fragment remains in the title');
  assert.equal(rt.title.includes('password:'), false);
  assert.equal(prep({ title }, 'reject').rejected, true);

  const tag = 'x'.repeat(25) + ' pass\u0001word: ABCDEFGHIJKLMNOP tail';
  const rg = prep({ tags: [tag] });
  assert.equal(rg.tags[0], 'xxxxxxxxxxxxxxxxxxxxxxxxx [REDACTED:credential-assignment]…');
  assert.equal(/ABCDEFGHIJ/.test(rg.tags[0]), false, 'no visible credential fragment remains in the tag');
  assert.equal(prep({ tags: [tag] }, 'reject').rejected, true);
});

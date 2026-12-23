import assert from 'node:assert/strict';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

const A20 = 'A'.repeat(20);
const B20 = 'B'.repeat(20);
const Q20 = 'Q'.repeat(20);
const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R111 clean title', body: 'R111 clean body', ...input }, { secretPolicy: policy });

/**
 * Round 111 (8.6.69) — reviewer-r107 FIX-1 (Medium, security): the 8.6.68 placeholder folding erased only balanced
 * [REDACTED:...] blocks with 1..64 chars, no nested brackets and one line; malformed blocks fell back to erasing
 * only the 10-char '[REDACTED:' literal, leaving ']' (or newlines/brackets) that cut token-class patterns and left
 * the suffix plaintext (e.g. sk-+A20+'[REDACTED:]'+B20) or missed a leading block entirely (sk-'[REDACTED:]'+Q20).
 * The folded scan view now erases ANY balanced bracket group by depth (any content, nested brackets, newlines,
 * 2048-char limit), swallows immediately following extra ']' closers, drops stray brackets, and maps the first kept
 * character after an unmatched '[' or '[REDACTED:' back to the bracket's raw index so a credential after it covers
 * the bracket/literal. It also closes arbitrary bracket noise ([note], [redacted:...]), parentheses are NOT folded.
 */
test('R111/FIX-1: malformed, nested, newline, overlong or extra-bracket placeholder blocks no longer leave a suffix or hide a leading credential', () => {
  const cases = [
    ['empty name mid', { body: 'sk-' + A20 + '[REDACTED:]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['empty name leading', { body: 'sk-[REDACTED:]' + Q20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['empty name password leading', { body: 'password: [REDACTED:]' + Q20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['empty name password mid', { body: 'password: ' + A20 + '[REDACTED:]' + B20 }, (r) => r.body, '[REDACTED:credential-assignment]'],
    ['legal block plus extra ]', { body: 'sk-' + A20 + '[REDACTED:fake]]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['65-char name', { body: 'sk-' + A20 + '[REDACTED:' + 'x'.repeat(65) + ']' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['nested inner brackets', { body: 'sk-' + A20 + '[REDACTED:fake[inner]]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['nested REDACTED blocks', { body: 'sk-' + A20 + '[REDACTED:fa[REDACTED:ke]]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['nested split block', { body: 'sk-' + A20 + '[REDACTED:fa[REDACTED:x]ke]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['newline inside block', { body: 'sk-' + A20 + '[REDACTED:fa\nke]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['CR inside block', { body: 'sk-' + A20 + '[REDACTED:fa\rke]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['empty name plus extra ]', { body: 'sk-' + A20 + '[REDACTED:]]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['arbitrary bracket noise', { body: 'sk-' + A20 + '[note]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['lowercase placeholder noise', { body: 'sk-' + A20 + '[redacted:fake]' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['stray close bracket', { body: 'sk-' + A20 + ']' + B20 }, (r) => r.body, '[REDACTED:openai-key]'],
    ['tag empty name mid', { tags: ['sk-' + A20 + '[REDACTED:]' + B20] }, (r) => r.tags[0], '[REDACTED:openai-key]…'],
    ['title leading empty name', { title: 'sk-[REDACTED:]' + Q20 }, (r) => r.title, '[REDACTED:openai-key]'],
    ['entity name empty name', { entities: [{ name: 'sk-' + A20 + '[REDACTED:]' + B20, kind: 'plain' }] }, (r) => r.entities[0].name, '[REDACTED:openai-key]'],
  ];
  for (const [name, input, get, expected] of cases) {
    const r = prep(input);
    assert.equal(get(r), expected, `${name} stored value`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep(input, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
});

test('R111/FIX-1: malformed cases persist cleanly through store write/update/writeMany, while closed placeholder mentions stay untouched', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const bad = 'sk-' + A20 + '[REDACTED:]' + B20;
  const w = store.write({ ...fields, class: 'episode', title: 'R111 malformed block', body: bad }).entry;
  assert.equal(w.body, '[REDACTED:openai-key]');
  const u = store.update(w.id, { title: 'R111 malformed block edited', expectedRevision: w.revision }).entry;
  assert.equal(u.body, '[REDACTED:openai-key]');
  const ids = store.writeMany([{ ...fields, class: 'episode', title: 'R111 malformed block many', body: 'sk-[REDACTED:]' + Q20 }]);
  assert.equal(store.get(ids[0]).entry.body, '[REDACTED:openai-key]');

  const benign = prep({ body: 'the docs mention [REDACTED:fake] and [REDACTED:openai-key] as placeholder labels; [REDACTED:] is an empty label; Use [REDACTED:api-key] where the API key goes' });
  assert.equal(benign.body, 'the docs mention [REDACTED:fake] and [REDACTED:openai-key] as placeholder labels; [REDACTED:] is an empty label; Use [REDACTED:api-key] where the API key goes');
  assert.equal(benign.flags.includes('secret-redacted'), false);
  // NOTE-3 documented trade-off: an unclosed placeholder followed by credential-looking text is conservatively
  // redacted (the bracket + literal prefix is now covered by the same placeholder, no nested [REDACTED:[REDACTED:).
  const unclosedMention = prep({ body: 'the docs show an unclosed [REDACTED:sk-' + A20 });
  assert.equal(unclosedMention.body, 'the docs show an unclosed [REDACTED:openai-key]');
  assert.ok(unclosedMention.flags.includes('secret-redacted'));
  assert.equal(prep({ body: 'the docs show an unclosed [REDACTED:sk-' + A20 }, 'reject').rejected, true);
});

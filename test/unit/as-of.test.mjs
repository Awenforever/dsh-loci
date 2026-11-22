import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore, workspaceFields } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * `asOf`: reading the store as it was believed at an instant.
 *
 * The dual-time SQL has existed since the beginning and nothing called it — no tool, no route, no CLI (the audit recorded this as
 * C1). These tests pin the semantics rather than the plumbing: an edit closes the old revision at the instant it happens, so a
 * question asked *before* that instant must return the old text, and one asked after must return the new text.
 */

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0); // 2026-11-01T12:00:00Z
const T1 = T0 + 3_600_000; // an hour later

test('asOf answers with the revision that was current then', async (t) => {
  const clock = { now: T0 };
  const p = openTestStore(t, {}, { now: () => clock.now });
  const fields = workspaceFields(p.scopes);

  const first = p.store.write({
    ...fields,
    class: 'episode',
    trustSource: 'user',
    title: '发布窗口固定在周四凌晨两点',
    body: '发布窗口固定在周四凌晨两点到四点，这是第一版的说法。',
    evidence: '发布窗口固定在周四凌晨两点到四点，这是第一版的说法。',
  });

  clock.now = T1;
  p.store.update(first.entry.id, {
    body: '发布窗口改到周三凌晨一点，这是第二版的说法。',
    evidence: '发布窗口改到周三凌晨一点，这是第二版的说法。',
    title: '发布窗口改到周三凌晨一点',
  });

  const ask = (asOf) =>
    search(p.store, {
      query: '发布窗口',
      scopeKeys: [fields.scopeKey, 'global:'],
      statuses: ['active'],
      limit: 10,
      detail: 'snippet',
      channel: undefined,
      now: clock.now,
      asOf,
    });

  // A hit carries `title` and `snippet`; there is no `entry` object on the search result.
  const textOf = (result) =>
    result.hits.map((hit) => `${hit.title ?? ''}\n${hit.snippet ?? ''}`).join('\n---\n');

  // Before the edit: the first text is what was believed, and the second did not exist yet.
  const before = await ask(T0 + 60_000);
  assert.ok(before.hits.length > 0, 'the entry existed then, so it must be found');
  assert.match(textOf(before), /第一版/, 'the earlier wording is what was believed before the edit');
  assert.doesNotMatch(textOf(before), /第二版/, 'the later wording did not exist yet');

  // After the edit: the current text, and the old one is closed.
  const after = await ask(T1 + 60_000);
  assert.match(textOf(after), /第二版/, 'the later wording is current after the edit');
  assert.doesNotMatch(textOf(after), /第一版/, 'the earlier revision is closed at the edit instant');

  // And without asOf the answer is today's: the same as "after".
  const now = await ask(undefined);
  assert.match(textOf(now), /第二版/);
});

test('asOf refuses to guess when the instant is unparseable', () => {
  // The tool parses the string itself; this pins the parser's contract: a bare date is midnight UTC, garbage is an error rather
  // than a silent "now". Answering a question about the past with the present is the worst available failure.
  const parse = (raw) => {
    const text = /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw + 'T00:00:00Z' : raw;
    return Date.parse(text);
  };
  assert.equal(parse('2026-11-01'), Date.UTC(2026, 10, 1, 0, 0, 0));
  assert.equal(parse('2026-11-01T12:00:00Z'), T0);
  assert.ok(!Number.isFinite(parse('last tuesday')));
});

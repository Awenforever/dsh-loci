import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 50 — `loci_recall` with `asOf` must answer with the revision that was current then.
 *
 * The store and `search()` had dual-time semantics, but the recall handler re-read `store.get(id)` (the head — the
 * present wording) for every hit. A question about the past got today's title and body while the header claimed
 * "as of <date>". The handler now reads the revision the search selected (`hit.revision`); historical rows are closed
 * by the edit that superseded them, so the "skip closed rows" guard applies only to present-day recalls. The as-of
 * view also labels a row that is superseded today as "superseded later" instead of plain "superseded".
 */

const T0 = Date.UTC(2026, 10, 1, 12, 0, 0); // 2026-11-01T12:00:00Z
const T1 = T0 + 3_600_000; // one hour later
const V1_TITLE = '发布窗口固定在周四凌晨两点';
const V1_BODY = '发布窗口固定在周四凌晨两点到四点，第一版说法。';
const V2_TITLE = '发布窗口改到周三凌晨一点';
const V2_BODY = '发布窗口改到周三凌晨一点，第二版说法。';

function harness(t) {
  const clock = { now: T0 };
  const opened = openTestStore(t, {}, { now: () => clock.now });
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = { agent: { session: { id: 'session-asof', header: { cwd: opened.home, agentPreset: 'ptc' } } }, signal: { aborted: false } };
  const fields = { scope: 'workspace', scopeKey: opened.scopes.workspace, scopeLabel: opened.scopes.labels?.workspace ?? 'workspace' };
  const first = opened.store.write({
    ...fields,
    class: 'episode',
    trustSource: 'user',
    title: V1_TITLE,
    body: V1_BODY,
    evidence: V1_BODY,
  });
  clock.now = T1;
  opened.store.update(first.entry.id, { title: V2_TITLE, body: V2_BODY, evidence: V2_BODY });
  const recall = byName.get('loci_recall');
  const ask = async (args) => {
    const value = await recall.execute(args, exec);
    const text = recall.output.render({}, value)[0].text;
    return { value, text };
  };
  return { ...opened, clock, recall, ask, id: first.entry.id };
}

test('loci_recall asOf returns the revision that was current then, not the present head', async (t) => {
  const h = harness(t);
  const before = await h.ask({ query: '发布窗口', asOf: new Date(T0 + 60_000).toISOString() });
  assert.equal(before.value.total, 1);
  assert.equal(before.value.returned, 1);
  const oldEntry = before.value.groups.episode[0];
  assert.equal(oldEntry.id, h.id);
  assert.equal(oldEntry.revision, 1, 'the historical revision is returned');
  assert.equal(oldEntry.title, V1_TITLE, 'the title believed then, not the present title');
  assert.equal(oldEntry.body, V1_BODY, 'the body believed then, not the present body');
  assert.equal(oldEntry.validTo, T1, 'the revision was closed at the edit instant');
  assert.ok(before.text.includes(V1_TITLE) && before.text.includes(V1_BODY), 'rendered text carries the first version');
  assert.ok(!before.text.includes(V2_TITLE) && !before.text.includes(V2_BODY), 'the later wording did not exist yet');
  assert.match(before.text, /superseded later/, 'a row closed by a later edit is not labelled plain superseded in an as-of view');

  const after = await h.ask({ query: '发布窗口', asOf: new Date(T1 + 60_000).toISOString() });
  assert.equal(after.value.groups.episode[0].revision, 2);
  assert.equal(after.value.groups.episode[0].title, V2_TITLE);
  assert.ok(after.text.includes(V2_TITLE) && after.text.includes(V2_BODY));
  assert.ok(!after.text.includes(V1_TITLE));
  assert.match(after.text, / · active /, 'the current revision is active at an instant after the edit');

  const now = await h.ask({ query: '发布窗口' });
  assert.equal(now.value.groups.episode[0].revision, 2);
  assert.equal(now.value.groups.episode[0].title, V2_TITLE);
  assert.match(now.text, / · active /);
  assert.doesNotMatch(now.text, /superseded later/, 'the plain present-day view keeps the stored status wording');
});

test('loci_recall asOf works for the no-query listing path too', async (t) => {
  const h = harness(t);
  const before = await h.ask({ asOf: new Date(T0 + 60_000).toISOString() });
  assert.equal(before.value.total, 1);
  assert.equal(before.value.returned, 1);
  assert.equal(before.value.groups.episode[0].revision, 1);
  assert.equal(before.value.groups.episode[0].title, V1_TITLE);
  assert.ok(before.text.includes(V1_TITLE) && !before.text.includes(V2_TITLE));

  const after = await h.ask({ asOf: new Date(T1 + 60_000).toISOString() });
  assert.equal(after.value.groups.episode[0].revision, 2);
  assert.equal(after.value.groups.episode[0].title, V2_TITLE);
  assert.ok(after.text.includes(V2_TITLE) && !after.text.includes(V1_TITLE));
});

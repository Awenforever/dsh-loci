import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import assert from 'node:assert/strict';

/**
 * The feed's tags, checked against the values the feed can actually send.
 *
 * This exists because of a regression that every other test accepted: the labels were rewritten to the *audit* verbs (`write`,
 * `verify`, `contest`) while `buildActivity()` normalises those into different words before the client ever sees them
 * (`added`, `revised`, `pinned` …). Every tag then rendered as the raw key `action.added` — a string on screen that no test was
 * looking for, because the dictionary still had *some* entries and nothing compared the two lists.
 *
 * The list below is not typed by hand: it is extracted from the normaliser, so adding a new action upstream fails this test until
 * the client can label it.
 */

const activity = readFileSync('src/host/store/activity.js', 'utf8');
const client = readFileSync('client.js', 'utf8');

/** Every `action: …` expression inside `normalize()`. */
function normalisedActions() {
  const start = activity.indexOf('function normalize(');
  assert.ok(start >= 0, 'buildActivity has a normalise step');
  const rest = activity.slice(start + 10);
  const end = rest.search(/^function /m);
  const body = end >= 0 ? rest.slice(0, end) : rest;

  const values = new Set();
  for (const match of body.matchAll(/action:\s*([^\n]+)/g)) {
    // Drop the value being compared (`=== 'purge'`), keep the value being emitted.
    const emitted = match[1].replace(/[!=]==\s*'[a-z]+'/g, '');
    for (const literal of emitted.matchAll(/'([a-z]+)'/g)) values.add(literal[1]);
  }
  // `action: writeKind(event)` holds no literals; the words live in the helper.
  const helper = activity.slice(activity.indexOf('function writeKind'), activity.indexOf('function writeKind') + 400);
  for (const literal of helper.matchAll(/'([a-z]+)'/g)) values.add(literal[1]);
  return [...values].sort();
}

test('every action the feed can send has a label', () => {
  const actions = normalisedActions();
  assert.ok(actions.length >= 8, `expected the normaliser to yield its action set, got ${actions.length}`);

  const missing = actions.filter((action) => !client.includes(`'action.${action}'`));
  assert.deepEqual(
    missing,
    [],
    `the feed can send ${missing.join(', ')} but the client dictionary has no label — that renders as the raw key`,
  );
});

test('no label describes an action the feed cannot send', () => {
  // The other half: a dictionary entry for an impossible value is a monument, and two of them were in here (`verified`, which is
  // not a value at all, and `disputed`, which comes from an audit event the feed does not carry).
  const actions = new Set(normalisedActions());
  const declared = [...client.matchAll(/'action\.([a-z]+)':/g)].map((match) => match[1]);
  const unreachable = declared.filter((action) => !actions.has(action));
  assert.deepEqual(unreachable, [], `labels for actions the feed never sends: ${unreachable.join(', ')}`);
});

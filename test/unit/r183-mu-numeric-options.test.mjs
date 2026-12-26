import assert from 'node:assert/strict';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes, selectScope } from '../../src/host/scope.js';
import { applySchema } from '../../src/host/store/schema.js';
import { closeDatabase, openDatabase } from '../../src/host/store/db.js';
import { MU_USE_WEIGHT, muAdvance, muDelta, muNow, muTrail } from '../../src/host/store/mu.js';
import { Store } from '../../src/host/store/store.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * Round 183 (8.6.133) — the μ clock's numeric options are finite numbers or non-blank numeric strings.
 *
 * Observed on the 8.6.132 source (probe-mu-r183.mjs; pure muDelta plus throwaway stores / an in-memory db):
 *   muDelta(3, 0, 1, undefined, { accretion: null | '' | '   ' | false | [] }) -> 0 (the growth term from `add` was
 *     silently replaced by zero novelty); accretion: true -> 0.693147 (1 × weight) and [0.5] -> 0.405465;
 *   muDelta(1, 0, -1) -> -Infinity (Math.log of a negative accretion); wAdd: true -> weight 1, [2] -> weight 2;
 *     wAdd: null -> weight 0;
 *   muDelta(true, 0) -> 0.693147 and muDelta([2], 0) -> 1.098612 (booleans / arrays counted as writes);
 *   muDelta(0, 0, 1, undefined, { superseded: true }) -> 0.693147 and { turn: true } -> 0.006931;
 *   a throwaway store with muAddWeight: -5 THREW `NOT NULL constraint failed: mu_event.mu` on every write (NaN μ).
 * Now: counts/weights use the rule; negative or malformed weights fall back to the default (wAdd 1, wUse
 * MU_USE_WEIGHT); 0 stays a real weight that turns the component off; accretion null/''/[]/false/true falls back to
 * growth; the trail stores sanitized counts and a real wall clock for `now`.
 */
const close = (a, b, msg) => assert.ok(Math.abs(a - b) < 1e-12, `${msg ?? ''} expected ${b}, got ${a}`);
const LN2 = Math.LN2;
const LN3 = Math.log(3);
const LN4 = Math.log(4);

test('muDelta: only a real number or numeric string is an accretion; null / blank / boolean / array fall back to growth', () => {
  close(muDelta(3, 0), LN4, 'baseline ln(1+3)');
  for (const raw of [undefined, null, '', '   ', '\t', 'abc', true, false, [], [0.5], {}, NaN, Infinity, -Infinity]) {
    close(muDelta(3, 0, 1, undefined, { accretion: raw }), LN4, `accretion=${JSON.stringify(raw)}`);
  }
  // Valid values keep their meaning: 0 means "nothing novel", a positive number or numeric string is used as given,
  // a negative number is clamped to 0 as before.
  close(muDelta(3, 0, 1, undefined, { accretion: 0 }), 0, 'accretion 0');
  close(muDelta(3, 0, 1, undefined, { accretion: 0.5 }), Math.log(1.5), 'accretion 0.5');
  close(muDelta(3, 0, 1, undefined, { accretion: '0.5' }), Math.log(1.5), 'accretion "0.5"');
  close(muDelta(3, 0, 1, undefined, { accretion: ' 0.5 ' }), Math.log(1.5), 'accretion " 0.5 "');
  close(muDelta(3, 0, 1, undefined, { accretion: 2 }), Math.log(3), 'accretion 2');
  close(muDelta(3, 0, 1, undefined, { accretion: -1 }), 0, 'accretion -1 clamps to 0');
  // The weight still scales accretion.
  close(muDelta(3, 0, 2, undefined, { accretion: 0.5 }), Math.log(2), 'accretion 0.5 x weight 2');
});

test('muDelta: weights are non-negative finite numbers (or numeric strings); negative / malformed weights fall back to the default', () => {
  close(muDelta(1, 0), LN2, 'default wAdd 1');
  close(muDelta(1, 0, 2), LN3, 'wAdd 2');
  close(muDelta(1, 0, '2'), LN3, 'wAdd "2"');
  close(muDelta(1, 0, 0), 0, 'wAdd 0 turns growth off');
  for (const raw of [-1, -0.5, null, true, false, [2], {}, '', '   ', 'abc', NaN, Infinity, -Infinity]) {
    close(muDelta(1, 0, raw), LN2, `wAdd=${JSON.stringify(raw)} falls back to 1`);
    close(muDelta(1, 0, raw, undefined, { accretion: 0.5 }), Math.log(1.5), `wAdd=${JSON.stringify(raw)} also scales accretion as 1`);
  }
  // wUse: default MU_USE_WEIGHT; bad or negative falls back to it; 0 turns activity off.
  close(muDelta(0, 3), Math.log(1 + 3 * MU_USE_WEIGHT), 'default wUse');
  close(muDelta(0, 3, 1, 0), 0, 'wUse 0 turns activity off');
  close(muDelta(0, 3, 1, 0.5), Math.log(1 + 1.5), 'wUse 0.5');
  close(muDelta(0, 3, 1, '0.5'), Math.log(1 + 1.5), 'wUse "0.5"');
  for (const raw of [-1, null, true, [0.5], '', 'abc', NaN]) {
    close(muDelta(0, 3, 1, raw), Math.log(1 + 3 * MU_USE_WEIGHT), `wUse=${JSON.stringify(raw)} falls back to MU_USE_WEIGHT`);
  }
  // And a defaulted delta is never NaN or negative.
  for (const [add, use, wAdd, wUse] of [[1, 0, -1, undefined], [0, 1, undefined, -1], [1, 0, null, null], [true, true, true, true]]) {
    const d = muDelta(add, use, wAdd, wUse);
    assert.ok(Number.isFinite(d) && d >= 0, `finite non-negative delta for ${JSON.stringify([add, use, wAdd, wUse])}: ${d}`);
  }
});

test('muDelta: add / use / superseded / turn accept only real counts and numeric strings; booleans and arrays are not counts', () => {
  close(muDelta('2', 0), LN3, 'add "2"');
  close(muDelta(2, 0), LN3, 'add 2');
  close(muDelta(' 2 ', 0), LN3, 'add " 2 "');
  for (const raw of [true, false, [2], {}, null, '', '   ', 'abc', NaN, -3]) {
    close(muDelta(raw, 0), 0, `add=${JSON.stringify(raw)} is zero`);
  }
  close(muDelta(0, '3'), Math.log(1 + 3 * MU_USE_WEIGHT), 'use "3"');
  for (const raw of [true, false, [3], {}, null, '', 'abc', NaN, -1]) {
    close(muDelta(0, raw), 0, `use=${JSON.stringify(raw)} is zero`);
  }
  close(muDelta(0, 0, 1, undefined, { superseded: 1 }), LN2, 'superseded 1');
  close(muDelta(0, 0, 1, undefined, { superseded: '1' }), LN2, 'superseded "1"');
  for (const raw of [true, [1], {}, null, '', 'abc', NaN, -1, 0]) {
    close(muDelta(0, 0, 1, undefined, { superseded: raw }), 0, `superseded=${JSON.stringify(raw)} is zero`);
  }
  close(muDelta(0, 0, 1, undefined, { turn: 1 }), 0.01 * LN2, 'turn 1');
  close(muDelta(0, 0, 1, undefined, { turn: '0.5' }), 0.01 * LN2 * 0.5, 'turn "0.5"');
  close(muDelta(0, 0, 1, undefined, { turn: 5 }), 0.01 * LN2, 'turn 5 clamps to 1');
  for (const raw of [true, [1], {}, null, '', 'abc', NaN, -1]) {
    close(muDelta(0, 0, 1, undefined, { turn: raw }), 0, `turn=${JSON.stringify(raw)} is zero`);
  }
  // Nothing at all still moves nothing (the load-bearing log(1) = 0), and a full write is ln(2) as before.
  assert.equal(muDelta(0, 0), 0);
  close(muDelta(1, 0), LN2);
  // A whole row of malformed options yields a finite, non-negative delta.
  const d = muDelta(true, [3], true, [1], { accretion: null, superseded: true, turn: [] });
  assert.equal(d, 0, 'malformed everything → zero movement');
});

test('muAdvance: junk options still write a finite trail row (in-memory db); the throwaway store no longer throws for muAddWeight: -5', (t) => {
  const db = openDatabase({ memory: true });
  try {
    applySchema(db, { pluginVersion: '0.0.0', now: 1 });
    const beforeNow = Date.now() - 5;
    const r = muAdvance(db, { add: 1, now: 'abc', reason: 'probe', wAdd: '2' });
    close(r.delta, LN3, 'add 1 with wAdd "2"');
    close(muNow(db), LN3, 'clock advanced by ln 3');
    const trail = muTrail(db, 5);
    assert.equal(trail.length, 1);
    assert.ok(Number.isFinite(trail[0].at) && trail[0].at >= beforeNow && trail[0].at <= Date.now(), `now: "abc" recorded a real wall clock, got ${trail[0].at}`);
    assert.equal(trail[0].add, 1);
    assert.equal(trail[0].use, 0);
    // Malformed counts do not move the clock and write no trail row.
    const r2 = muAdvance(db, { add: true, use: [3], reason: 'probe2', now: 1700000000000 });
    assert.deepEqual(r2, { from: muNow(db), to: muNow(db), delta: 0 });
    assert.equal(muTrail(db, 5).length, 1, 'a zero delta records no event');
    // A valid numeric-string now is kept exactly.
    const r3 = muAdvance(db, { use: 3, reason: 'probe3', now: '1700000000000', wUse: '0.5' });
    close(r3.delta, Math.log(1 + 1.5), 'use 3 with wUse "0.5"');
    const t3 = muTrail(db, 5)[1];
    assert.equal(t3.at, 1700000000000, 'numeric-string now stored as the number');
    assert.equal(t3.use, 3);
  } finally {
    closeDatabase(db);
  }

  // The user-facing path: a throwaway store whose config carries a negative weight used to fail every write.
  const home = mkdtempSync(join(tmpdir(), 'loci-r183-mu-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const memRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(memRoot);
  const effective = effectiveConfig({ muAddWeight: -5 });
  const store = new Store({ memoryRoot: memRoot, paths, config: effective, live: (key) => effective[key], pluginVersion: '1.0.0' });
  try {
    const scopes = resolveScopes({ sessionId: 'session-r183', cwd: home });
    const { scope, key, label: scopeLabel } = selectScope(scopes, 'workspace');
    const entry = store.write({ scope, scopeKey: key, scopeLabel, status: 'active', trustSource: 'user', class: 'episode', title: 'r183 write with a negative muAddWeight', body: 'the write must land and the clock must advance by ln 2 (weight falls back to the default 1).' });
    assert.ok(entry && entry.entry && entry.entry.id, 'the write succeeded (store.write returns {entry, ...})');
    close(store.muNow(), LN2, 'negative muAddWeight fell back to the default weight 1');
    assert.equal(store.muTrail(5).length, 1);
  } finally {
    store.close();
  }
});

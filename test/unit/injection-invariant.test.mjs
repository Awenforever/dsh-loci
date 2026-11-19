import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The invariant that keeps this from being fixed a fourth time.
 *
 * `dsh-loci` has broken conversation logs three times by handing the Host a message it would later refuse:
 *  1. a missing protected head (2026-11-16);
 *  2. a missing message id on the *assist* path;
 *  3. a missing message id on the *slice/rescue* path (2026-11-18, six conversations, 108 events).
 *
 * Each fix repaired the call site that was known to be broken. None of them made the *next* call site safe,
 * which is why there was a next one. So this test does not check a call site — it checks that the shape has
 * exactly one home.
 *
 * The rule: **`decision.messages` may only grow inside `inject/message.js`.** Anywhere else that spreads the
 * existing messages and appends an object literal is building a message by hand, and a message built by hand is
 * a message nobody validated.
 */

const ROOT = new URL('../../src/host/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** Every `.js` file under `src/host`. */
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name.endsWith('.js')) out.push(path);
  }
  return out;
}

/** The one file allowed to append to a decision's message list. */
const ALLOWED = join(ROOT, 'inject', 'message.js').replace(/\\/g, '/');

const relative = (path) => path.replace(/\\/g, '/').split('/src/host/')[1] ?? path;

test('only inject/message.js appends to decision.messages', () => {
  const offenders = [];
  for (const path of walk(ROOT)) {
    if (path.replace(/\\/g, '/') === ALLOWED) continue;
    const source = readFileSync(path, 'utf8');
    // Both spellings that have actually appeared: the spread-then-literal form, and an explicit push.
    const spreads = /messages\s*:\s*\[[\s\S]{0,120}?\.\.\.\s*decision\.messages/.test(source);
    const pushes = /decision\.messages\s*\.\s*push\s*\(/.test(source);
    if (spreads || pushes) offenders.push(relative(path));
  }
  assert.deepEqual(
    offenders,
    [],
    `these files build a message by hand instead of going through inject/message.js: ${offenders.join(', ')}`,
  );
});

test('nothing constructs a raw role:"user" message literal', () => {
  // A narrower check than the one above, deliberately overlapping: the spread form could be written differently
  // tomorrow, but the literal is what makes it a message.
  const offenders = [];
  for (const path of walk(ROOT)) {
    if (path.replace(/\\/g, '/') === ALLOWED) continue;
    const source = readFileSync(path, 'utf8');
    // `{ role: 'user', source: …` on one line is a message being built. The capture buffer uses
    // `{ role: 'user', text }`, which is a different shape and is matched by its own pattern.
    for (const match of source.matchAll(/\{\s*role:\s*'user'\s*,\s*source:/g)) {
      const before = source.slice(0, match.index);
      const line = before.split('\n').length;
      offenders.push(`${relative(path)}:${line}`);
    }
  }
  assert.deepEqual(offenders, [], `raw user message literals found at ${offenders.join(', ')}`);
});

test('nothing injects into a conversation any more', () => {
  // This test used to assert the opposite: that every recall injection routed through `withMessage`, because 7.2.0
  // shipped an injected message without an `id`, the Host refused it, and six conversations were lost. The fix was a
  // factory every call site had to use.
  //
  // The whole surface is gone now, and the guarantee that replaces it is stronger and simpler: `index.js` must not
  // touch the waterfall at all. A memory reaches a turn because the model called a tool, not because the plugin decided
  // to put it there — so the failure mode this test was built around cannot recur, and the assertion becomes the
  // absence rather than the discipline.
  const source = readFileSync(join(ROOT, 'index.js'), 'utf8');
  assert.ok(
    !source.includes("ctx.on('agent/pre-step'"),
    'index.js must not register a pre-step handler: recall is a tool the protocol calls, not a message arriving',
  );
  assert.ok(
    !source.includes('injectedMessage'),
    'index.js must not build injected messages: the surface went with both pre-step handlers',
  );
  assert.ok(!source.includes('withRecallMessage'), 'the injection helper must be gone, not merely unused');
});

import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../src/host/index.js';

/**
 * The host `apply()` — the one function nobody tested.
 *
 * A `capture` reference survived the deletion of the capture layer and sat in `apply()`'s return object. Loading the
 * plugin threw `ReferenceError: capture is not defined` at the *end* of activation, after the protocol block had been
 * written into `AGENTS.md` and every tool registered, so the failure looked like a half-installed plugin with a
 * modified governance file. The whole suite was green throughout, because every test exercised a piece of the plugin
 * and none exercised activating it.
 *
 * This test is deliberately shallow: it does not check behaviour, only that the wiring can be constructed and torn
 * down. That is exactly the class of defect it exists to catch.
 */

/** The smallest context `apply()` can be given, recording what was registered. */
function fakeContext() {
  const registered = { tools: [], sections: [], effects: [], listeners: [], injections: [] };
  const ctx = {
    effect(factory, label) {
      // Cordis effects are functions returning a disposer; call the factory so the disposer is captured.
      const disposer = factory();
      registered.effects.push({ label, dispose: disposer });
      return () => disposer?.();
    },
    systemPrompt: {
      section(section) {
        registered.sections.push(section);
        return () => {};
      },
    },
    tools: {
      register(tool) {
        registered.tools.push(tool);
        return () => {};
      },
    },
    on(event, handler) {
      registered.listeners.push({ event, handler });
      return () => {};
    },
    inject(deps, callback) {
      registered.injections.push(deps);
      // Deliberately not invoking the callback: it needs `llm`, `connection`, `commands` and the like, which a fake
      // context cannot honestly provide. The point is that `apply()` reaches here and returns.
      void callback;
      return () => {};
    },
    get() {
      return undefined;
    },
  };
  return { ctx, registered };
}

test('apply() activates and disposes without throwing', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-apply-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { ctx, registered } = fakeContext();
  const handle = apply(ctx, { home });

  // The failure this test exists for was in the return value, so both the call and the shape matter.
  assert.ok(handle !== undefined, 'apply() must return a handle');
  assert.equal(typeof handle.dispose, 'function');
  assert.ok(handle.store !== undefined, 'the handle exposes the store');
  assert.ok(Array.isArray(registered.tools) && registered.tools.length >= 4, 'tools must be registered');
  assert.ok(registered.sections.length >= 1, 'the static section must be registered');

  // Disposal must not throw either: a broken disposer would strand the protocol block in AGENTS.md.
  handle.dispose();
  assert.ok(registered.effects.length > 0, 'effects must have been registered');
});

test('apply() writes the protocol block into the home it was given', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-apply-'));
  const { ctx } = fakeContext();
  const handle = apply(ctx, { home });
  t.after(() => {
    handle.dispose();
    rmSync(home, { recursive: true, force: true });
  });

  const agents = readFileSync(join(home, 'AGENTS.md'), 'utf8');
  assert.ok(agents.includes('dsh-loci:protocol'), 'the protocol block must be installed in the configured home');
});

test('disposing removes the protocol block it installed', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-apply-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { ctx } = fakeContext();
  const handle = apply(ctx, { home });
  handle.dispose();

  // The audit found this missing: the code said it removed the block on dispose and nothing ever did.
  const agents = readFileSync(join(home, 'AGENTS.md'), 'utf8');
  assert.ok(!agents.includes('dsh-loci:protocol'), 'disabling the plugin must not leave its instructions behind');
});

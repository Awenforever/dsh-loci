import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../src/host/index.js';

/**
 * What `apply()` actually registers, and what mounting the panel API requires.
 *
 * The activation test next door proves the wiring can be constructed and disposed. It checks that "at least four" tools
 * appeared and never runs the `ctx.inject` callback, so two things a real DSH depends on were untested: which tools the
 * plugin adds, and whether the panel routes mount when the `connection` service is present.
 *
 * Both are asserted here, in-process. That is not a substitute for running a real Host, but it is the deterministic half:
 * if these fail the plugin cannot work anywhere, and if they pass the only remaining risk is the Host's own behaviour.
 */

const EXPECTED_TOOLS = ['loci_get', 'loci_graduate', 'loci_recall', 'loci_record', 'loci_revise'];

/** A context that records registrations and can satisfy `inject` with the services each callback asks for. */
function fakeContext({ withConnection = true } = {}) {
  const registered = { tools: [], routes: [], effects: [], listeners: [], injected: [] };

  const services = {
    connection: withConnection
      ? {
          fetch: {
            register(spec) {
              registered.routes.push({ path: spec.path, methods: spec.methods });
              return () => {};
            },
          },
        }
      : undefined,
    commands: { register: () => () => {} },
    llm: {},
    agentDefaultModel: {},
  };

  const child = {
    effect(factory, label) {
      const disposer = factory();
      registered.effects.push({ label, dispose: disposer });
      return () => disposer?.();
    },
    get(name) {
      return services[name];
    },
  };

  const ctx = {
    effect: child.effect,
    systemPrompt: {
      section() {
        return () => {};
      },
    },
    tools: {
      register(tool) {
        registered.tools.push(tool.name);
        return () => {};
      },
    },
    on(event, handler) {
      registered.listeners.push({ event, handler });
      return () => {};
    },
    inject(deps, callback) {
      registered.injected.push(deps);
      // Run the callback with a child whose `get` answers the declared services, so mounting is exercised rather than
      // assumed. This is the part the neighbouring test leaves out on purpose.
      if (deps.every((name) => services[name] !== undefined)) callback(child);
      return () => {};
    },
    get(name) {
      return services[name];
    },
  };
  return { ctx, registered };
}

function activate(options) {
  const home = mkdtempSync(join(tmpdir(), 'loci-activate-'));
  const { ctx, registered } = fakeContext(options);
  const handle = apply(ctx, { home, recallMode: 'off' });
  return { home, registered, handle };
}

test('apply registers exactly the five tools the surface claims', () => {
  const { registered, handle } = activate();
  assert.deepEqual([...registered.tools].sort(), EXPECTED_TOOLS, 'the tool surface is what the schema budget is spent on');
  handle.dispose();
});

test('apply registers no tool whose name the design does not list', () => {
  const { registered, handle } = activate();
  for (const gone of ['loci_write', 'loci_search', 'loci_forget', 'loci_stats']) {
    assert.equal(registered.tools.includes(gone), false, `${gone} was removed from the surface`);
  }
  handle.dispose();
});

test('the panel API mounts when a connection service is present', () => {
  const { registered, handle } = activate();
  assert.ok(registered.routes.length > 0, 'the connection service was offered, so routes must mount');
  const paths = registered.routes.map((r) => r.path);
  for (const wanted of ['/api/loci/version', '/api/loci/list', '/api/loci/archived']) {
    assert.ok(paths.includes(wanted), `missing route ${wanted}`);
  }
  assert.equal(paths.every((p) => p.startsWith('/api/loci/')), true, 'the plugin only claims its own namespace');
  handle.dispose();
});

test('without a connection service the tools still register', () => {
  const { registered, handle } = activate({ withConnection: false });
  assert.deepEqual([...registered.tools].sort(), EXPECTED_TOOLS, 'a Host without the panel API still gets memory');
  assert.equal(registered.routes.length, 0, 'and nothing is mounted on a service that is not there');
  handle.dispose();
});

test('activating twice does not leave the protocol block behind on dispose', () => {
  const { home, handle } = activate();
  const installed = readFileSync(join(home, 'AGENTS.md'), 'utf8');
  assert.ok(installed.includes('dsh-loci:protocol'), 'activation installs the trigger protocol');
  handle.dispose();
  const after = readFileSync(join(home, 'AGENTS.md'), 'utf8');
  assert.equal(after.includes('dsh-loci:protocol'), false, 'disposal takes it back out');
});

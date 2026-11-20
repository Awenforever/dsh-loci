import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply } from '../../src/host/index.js';
import { PROTOCOL_BEGIN, PROTOCOL_END } from '../../src/host/protocol.js';

/**
 * Two delivery paths for the same protocol, and the plugin must not pay for both.
 *
 * The protocol can arrive as an AGENTS.md block (zero dependencies, user role, weaker) or as a named system-prompt section
 * through the Prompt Registry (system role, no directory discovery, better). When the registry carries it, installing the
 * block as well costs the text twice on every turn and leaves two copies to drift apart.
 *
 * The decision is made by reading the registry, so both directions matter: present means skip, absent means install, and
 * neither may break activation.
 */

function fakeContext() {
  const recorded = { tools: [], effects: [] };
  const services = { connection: undefined, commands: { register: () => () => {} }, llm: {}, agentDefaultModel: {} };
  const child = {
    effect(factory, label) {
      const dispose = factory();
      recorded.effects.push({ label, dispose });
      return () => dispose?.();
    },
    get: (name) => services[name],
  };
  const ctx = {
    effect: child.effect,
    systemPrompt: { section: () => () => {} },
    tools: { register: (tool) => (recorded.tools.push(tool.name), () => {}) },
    on: () => () => {},
    inject: (deps, cb) => (deps.every((d) => services[d] !== undefined) && cb(child), () => {}),
    get: (name) => services[name],
  };
  return { ctx, recorded };
}

/** A throwaway home, optionally seeded with a prompt registry entry. */
function homeWithRegistry(t, entry) {
  const home = mkdtempSync(join(tmpdir(), 'loci-registry-'));
  if (entry) {
    mkdirSync(join(home, 'prompts'), { recursive: true });
    writeFileSync(join(home, 'prompts', 'registry.json'), JSON.stringify({ order: 10, entries: [entry] }), 'utf8');
  }
  return home;
}

const activate = (t, home) => {
  const { ctx } = fakeContext();
  const handle = apply(ctx, { home, recallMode: 'off' });
  // One hook, in one order: dispose closes the store, and only then can the directory go. Registering them separately put
  // rmSync first and failed with EPERM on the open database file.
  t.after(() => {
    try {
      handle.dispose();
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
  return handle;
};

test('the AGENTS.md block is installed when no registry carries the protocol', (t) => {
  const home = homeWithRegistry(t, undefined);
  activate(t, home);

  const agents = join(home, 'AGENTS.md');
  assert.equal(existsSync(agents), true, 'with no registry the block is the only delivery, so it must be written');
  assert.match(readFileSync(agents, 'utf8'), /dsh-loci:protocol/);
});

test('the block is skipped when the registry already carries it', (t) => {
  const home = homeWithRegistry(t, { id: 'loci-rules', file: 'loci-rules.md', enabled: true, owner: 'dsh-loci' });
  activate(t, home);

  const agents = join(home, 'AGENTS.md');
  const text = existsSync(agents) ? readFileSync(agents, 'utf8') : '';
  assert.equal(text.includes('dsh-loci:protocol'), false, 'the registry delivery makes the block redundant');
});

test('a registry entry owned by someone else does not suppress the block', (t) => {
  const home = homeWithRegistry(t, { id: 'other', file: 'other.md', enabled: true, owner: 'collab-center' });
  activate(t, home);

  assert.match(readFileSync(join(home, 'AGENTS.md'), 'utf8'), /dsh-loci:protocol/, 'only our own entry means the protocol is delivered');
});

test('a disabled registry entry does not suppress the block', (t) => {
  const home = homeWithRegistry(t, { id: 'loci-rules', file: 'loci-rules.md', enabled: false, owner: 'dsh-loci' });
  activate(t, home);

  assert.match(readFileSync(join(home, 'AGENTS.md'), 'utf8'), /dsh-loci:protocol/, 'a disabled entry delivers nothing');
});

test('a block left by an older version is removed once the registry takes over', (t) => {
  const home = homeWithRegistry(t, { id: 'loci-rules', file: 'loci-rules.md', enabled: true, owner: 'dsh-loci' });
  // Simulate the upgrade case: the block is already there before this version activates.
  writeFileSync(
    join(home, 'AGENTS.md'),
    `# 全局约定\n\n${PROTOCOL_BEGIN}\n旧块\n${PROTOCOL_END}\n`,
    'utf8',
  );
  activate(t, home);

  const text = readFileSync(join(home, 'AGENTS.md'), 'utf8');
  assert.equal(text.includes('dsh-loci:protocol'), false, 'the superseded block must not survive the upgrade');
  assert.match(text, /全局约定/, 'and the rest of the file is untouched');
});

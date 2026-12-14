import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

/**
 * The compatibility probe is the only check that runs against a real Host
 * package rather than against this repository's own fixtures. These tests keep
 * its two contracts honest: it reads a plain npm install (`--dir`, the 0.3
 * layout), and a missing member is a failure rather than a pass.
 */
const probe = fileURLToPath(new URL('../../scripts/compat-probe.mjs', import.meta.url));

/** One package file with the exact text the probe looks for. */
const FIXTURE = [
  ['node_modules/@deepseek-ai/dsh/package.json', JSON.stringify({ name: '@deepseek-ai/dsh', version: '9.9.9-fixture' })],
  ['node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js', 'interpolate order section('],
  ['node_modules/@deepseek-ai/dsh-tools/lib/index.js', 'super(ctx, "tools") register('],
  ['node_modules/@deepseek-ai/dsh-session-store/lib/index.js', '"session/event"'],
  ['node_modules/@deepseek-ai/dsh-session/lib/index.js', '"user/message"'],
  ['node_modules/@deepseek-ai/dsh-commands/lib/index.js', 'super(ctx, "commands") register('],
  ['node_modules/@deepseek-ai/dsh-client-connection/lib/index.js', 'super(ctx, "connection") fetch'],
  ['node_modules/@deepseek-ai/dsh-session-title/lib/index.js', 'super(ctx, "sessionTitle") get(session'],
  ['node_modules/@deepseek-ai/dsh-agent-default-model/lib/index.js', '"agentDefaultModel" currentSelection('],
  ['node_modules/@deepseek-ai/dsh-llm/lib/index.js', 'super(ctx, "llm") stream(options'],
  ['node_modules/@deepseek-ai/dsh-client-modules/lib/index.js', 'dsh.client immediately'],
];

/** Build a throwaway install root and return its path. */
function fixture(t, overrides = {}) {
  const root = mkdtempSync(join(tmpdir(), 'loci-probe-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [relative, content] of FIXTURE) {
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, overrides[relative] ?? content, 'utf8');
  }
  return root;
}

/** Run the probe against one directory. */
function run(root) {
  return spawnSync(process.execPath, [probe, '--dir', root], { encoding: 'utf8' });
}

test('a complete install passes every surface check', (t) => {
  const result = run(fixture(t));
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /host\s+: 9\.9\.9-fixture/);
  assert.match(result.stdout, /9\/9 checks passed/);
});

test('a missing stream() is a failure, not a pass', (t) => {
  const root = fixture(t, {
    'node_modules/@deepseek-ai/dsh-llm/lib/index.js': 'super(ctx, "llm")',
  });
  const result = run(root);
  assert.equal(result.status, 1);
  assert.match(result.stdout, /\[FAIL\] llm stream/);
  assert.match(result.stdout, /missing: stream\(options/);
});

test('an install without the host manifest is a usage problem', (t) => {
  const root = fixture(t);
  rmSync(join(root, 'node_modules/@deepseek-ai/dsh/package.json'));
  const result = run(root);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /has no node_modules\/@deepseek-ai\/dsh\/package\.json/);
});

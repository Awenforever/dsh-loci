import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

/** The help text is the only discovery surface for operators; verification and tree commands must be listed. */
test('help lists the read-only tree/preview and user-triggered verify commands with the not-run/valentines caveat', () => {
  const run = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', 'scripts/cli.mjs', 'help'], { encoding: 'utf8' });
  assert.equal(run.status, 0);
  for (const needle of ['procedure-tree', 'verify-preview', 'verify-run --id <id>', 'verify-audit [--last N]', 'valentines host only', 'never changes memory']) {
    assert.ok(run.stdout.includes(needle), `help should mention: ${needle}`);
  }
});

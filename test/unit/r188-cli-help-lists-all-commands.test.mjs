import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 188 (8.6.138) — the CLI's own help text lists every command it dispatches.
 *
 * Observed on the 8.6.137 source: `dsh-loci help` (and `--help` / `-h`) printed 28 commands but not `exempt` — the
 * command exists (scripts/cli.mjs case 'exempt', usage line `usage: dsh-loci exempt [--session <id>] [--allow]
 * [--reason <text>] [--json] [--home <dir>]`, tests r155) and is the documented way to declare or lift a session's
 * exemption from memory injection, but an operator reading the help could not discover it. The `help` verb itself
 * (`help | --help | -h`, case 'help') was not named as a command line either.
 * Fix: one help line for `exempt` (list / exempt one / lift with --allow) and one for `help`. This test spawns the
 * CLI's help with an explicit throwaway `--home` (never the default home) and asserts every dispatched command
 * appears, plus `exempt`'s options. The CLI resolves a word that is not a known command as plain help with exit 0
 * (COMMANDS is an allow-list); that fallback is recorded as-is, now carrying the new lines.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const COMMANDS = [
  'doctor', 'stats', 'procedure-tree', 'boundary-op', 'archive', 'restore', 'release-quarantine', 'verify-run',
  'verify-audit', 'verify-preview', 'journal', 'search', 'show', 'exempt', 'review', 'verify', 'export', 'import',
  'reindex', 'maintenance', 'snapshots', 'snapshot', 'migrate', 'rollback', 'purge', 'semantic-verify-assets',
  'semantic-detect', 'semantic-search', 'version', 'help',
];
function runCli(args) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r188-'));
  try {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home },
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

test('dsh-loci help lists every dispatched command, including exempt with its options', () => {
  for (const args of [['help'], ['--help'], ['-h']]) {
    const r = runCli(args);
    assert.equal(r.status, 0, `${args[0]} exits 0`);
    const text = r.stdout;
    assert.match(text, /^dsh-loci <command> \[options\]/);
    for (const cmd of COMMANDS) {
      const escaped = cmd.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      assert.ok(new RegExp(`(^|[\\s|])${escaped}(?=[\\s|\\[<]|$)`).test(text), `help (${args[0]}) lists ${cmd}`);
    }
    const exemptLine = text.split('\n').find((line) => /^\s*exempt \[--session <id>\]/.test(line));
    assert.ok(exemptLine, `help (${args[0]}) has a dedicated exempt line`);
    for (const opt of ['--session <id>', '--allow', '--reason <text>', 'exempt from memory injection']) {
      assert.ok(exemptLine.includes(opt), `exempt help line mentions ${opt}`);
    }
    // Nothing else in the help block names exempt as a command line before the dedicated line.
    const lines = text.split('\n').filter((line) => /^\s*exempt\b/.test(line));
    assert.equal(lines.length, 1, `help (${args[0]}) mentions exempt exactly once as a command`);
  }
});

test('a word that is not a known command falls back to the same help (now with exempt) and exits 0', () => {
  const r = runCli(['not-a-command']);
  assert.equal(r.status, 0, 'observed CLI behaviour: unknown words are not in COMMANDS and resolve as plain help');
  assert.match(r.stdout, /(^|\n)\s*exempt \[--session <id>\] \[--allow\] \[--reason <text>\]/);
  assert.match(r.stdout, /(^|\n)\s*help \| --help \| -h\s/);
  assert.match(r.stdout, /(^|\n)\s*doctor\|? |doctor \| stats/);
});

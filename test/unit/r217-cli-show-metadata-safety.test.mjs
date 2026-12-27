import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 216 (8.6.167) — the human `dsh-loci show <id>` view keeps every single-line metadata label on one safe
 * printable line. Stored lesson fields (`attempt`, `next`, `outcome`, `when`) pass cleanText, which keeps newlines;
 * procedure fields (`goal`, `outcomeKey`, `steps`, `verifyCmd`) are stored as supplied. Before, show printed them raw.
 *
 * Observed on the 8.6.166 source with probe-show-meta-r217.mjs (throwaway Harness home, real Store.write, real CLI
 * `show <id> --home <tmp>`, subprocess exit 0, stderr 0 bytes, cleanup removed, leftovers 0):
 *   procedure: stdout_len 804, contains_esc true, contains_c0_c1 true; injected lines: FAKE when, FAKE goal,
 *              FAKE outcome, "FAKE step ESC[2J hidden", FAKE verify; shown before folding: "when: staging",
 *              "goal: Deploy", "outcome key: done ESC[31m", "step 1: first", "verify (not run yet): echo ok".
 *   episode:   stdout_len 572, contains_esc false, contains_c0_c1 false; injected lines: FAKE episode when, FAKE
 *              attempt, FAKE next, FAKE episode outcome; shown before folding: "attempt: try", "next: do",
 *              "outcome: done", "when: when".
 *   `--json`: entry carries the raw stored strings (goal has newline, outcomeKey raw ESC, steps[0] has newline,
 *              verifyCmd has newline) — machine output, deliberately unchanged.
 * Fix (scripts/cli.mjs human show path only): the lesson label loop, procedure goal/outcomeKey, string steps and
 * verifyCmd pass through outlineFragment (now exported from src/host/store/procedure-tree.js; same primitive as the
 * 8.6.165 outline and 8.6.166 branch lines): ANSI CSI removed, cleanText controls -> spaces and bidi/zero-width
 * dropped, whitespace folded, trimmed. Healthy lines are byte-for-byte unchanged; non-string steps keep their
 * JSON.stringify rendering; `--json` is untouched.
 */
const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repo, 'scripts', 'cli.mjs');
const run = (args, home) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { encoding: 'utf8', timeout: 60_000 });
const ESC = String.fromCharCode(27);
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-showmeta-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.167' });
  const scopes = resolveScopes({ sessionId: 'r217-cli-show-test', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active' };
  const write = (input) => store.write({ ...fields, ...input }).entry;
  const proc = write({ class: 'procedure', title: 'Show hostile procedure', body: 'Procedure body line one.\nBody line two.', goal: 'Deploy\nFAKE goal', outcomeKey: `done ${ESC}[31m\nFAKE outcome`, whenCondition: 'staging\nFAKE when', steps: [`first\nFAKE step${ESC}[2Jhidden`, 'second step 😀', { structured: true }], verifyCmd: 'echo ok\nFAKE verify' });
  const ep = write({ class: 'episode', title: 'Show hostile episode', body: 'Episode body.', whenCondition: 'when\nFAKE episode when', attempt: 'try\nFAKE attempt', next: 'do\nFAKE next', outcome: 'done\nFAKE episode outcome' });
  const healthy = write({ class: 'procedure', title: 'Show healthy procedure', body: 'Healthy body.', goal: 'demo goal', outcomeKey: 'demo done', whenCondition: 'when demo', steps: ['one step', 'two step'], verifyCmd: 'node -e "process.exit(0)"' });
  const healthyEp = write({ class: 'episode', title: 'Show healthy episode', body: 'Healthy episode body.', whenCondition: 'when healthy', attempt: 'try healthy', next: 'do healthy', outcome: 'done healthy' });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, proc, ep, healthy, healthyEp };
}
const outputLines = (r) => String(r.stdout).split(/\r?\n/);

test('CLI show renders procedure goal/outcomeKey/when/steps/verifyCmd as single safe lines (no injected lines, no ESC)', (t) => {
  const { home, proc } = fixture(t);
  const r = run(['show', proc.id], home);
  assert.equal(r.status, 0, r.stderr);
  const out = String(r.stdout);
  assert.equal(out.includes(ESC), false, 'no ESC reaches the terminal');
  assert.equal(CONTROL.test(out), false, 'no C0/C1 control in the human view');
  const lines = outputLines(r);
  for (const label of ['FAKE goal', 'FAKE outcome', 'FAKE when', 'FAKE verify']) assert.equal(lines.includes(label), false, `no injected line ${label}`);
  assert.equal(lines.some((line) => line.startsWith('FAKE step')), false, 'no injected step line');
  assert.equal(lines.includes('when: staging FAKE when'), true);
  assert.equal(lines.includes('goal: Deploy FAKE goal'), true);
  assert.equal(lines.includes('outcome key: done FAKE outcome'), true, 'the whole CSI is removed, newline folded');
  assert.equal(lines.includes('step 1: first FAKE stephidden'), true, 'CSI removed leaves the adjacent words as stored');
  assert.equal(lines.includes('step 2: second step 😀'), true, 'healthy emoji step unchanged');
  assert.equal(lines.includes('step 3: {"structured":true}'), true, 'non-string step keeps its JSON rendering');
  assert.equal(lines.includes('verify (not run yet): echo ok FAKE verify'), true);
  assert.equal(out.includes('Procedure body line one.'), true, 'the body is still shown as its own multi-line block');
  // body line two is part of the body block, not an injected metadata line
  assert.equal(lines.filter((line) => line.startsWith('FAKE ')).length, 0);
});

test('CLI show renders stored lesson fields (attempt/next/outcome/when) on one line each, for episodes too', (t) => {
  const { home, ep } = fixture(t);
  const r = run(['show', ep.id], home);
  assert.equal(r.status, 0, r.stderr);
  const lines = outputLines(r);
  for (const label of ['FAKE attempt', 'FAKE next', 'FAKE episode outcome', 'FAKE episode when']) assert.equal(lines.includes(label), false, `no injected line ${label}`);
  assert.equal(lines.includes('attempt: try FAKE attempt'), true);
  assert.equal(lines.includes('next: do FAKE next'), true);
  assert.equal(lines.includes('outcome: done FAKE episode outcome'), true);
  assert.equal(lines.includes('when: when FAKE episode when'), true);
  assert.equal(lines.filter((line) => line.startsWith('FAKE ')).length, 0);
});

test('healthy human views are unchanged and --json still returns the raw stored strings', (t) => {
  const { home, proc, healthy, healthyEp, ep } = fixture(t);
  const ok = run(['show', healthy.id], home);
  assert.equal(ok.status, 0, ok.stderr);
  const okLines = outputLines(ok);
  for (const expected of ['when: when demo', 'goal: demo goal', 'outcome key: demo done', 'step 1: one step', 'step 2: two step', 'verify (not run yet): node -e "process.exit(0)"']) assert.equal(okLines.includes(expected), true, expected);
  const okEp = run(['show', healthyEp.id], home);
  assert.equal(okEp.status, 0, okEp.stderr);
  for (const expected of ['when: when healthy', 'attempt: try healthy', 'next: do healthy', 'outcome: done healthy']) assert.equal(outputLines(okEp).includes(expected), true, expected);
  const j = run(['show', proc.id, '--json'], home);
  assert.equal(j.status, 0, j.stderr);
  const parsed = JSON.parse(j.stdout);
  const entry = parsed.entry;
  assert.equal(entry.goal, 'Deploy\nFAKE goal', '--json keeps the stored newline');
  assert.equal(entry.outcomeKey, `done ${ESC}[31m\nFAKE outcome`, '--json keeps the raw stored ESC');
  assert.equal(entry.steps[0], `first\nFAKE step${ESC}[2Jhidden`);
  assert.equal(entry.verifyCmd, 'echo ok\nFAKE verify');
  assert.equal(entry.whenCondition, 'staging\nFAKE when');
  const je = JSON.parse(run(['show', ep.id, '--json'], home).stdout);
  assert.equal(je.entry.attempt, 'try\nFAKE attempt');
  assert.equal(je.entry.next, 'do\nFAKE next');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 193 (8.6.143) — `dsh-loci exempt`: a blank `--reason` value falls back to the documented default.
 *
 * Observed on the 8.6.142 source (probe-exempt-reason-r193.mjs, throwaway --home + DSH_HOME, lines 10, cleanup removed):
 *  - `exempt --session r193-empty --reason '' --json` → exit 0, {session_id:"r193-empty", exempt:true, reason:""}
 *  - `--reason '   '` → reason "   "; `--reason '\t'` → tab stored; `--reason ' \t \n '` → stored verbatim.
 *  - plain listing showed `  r193-empty · ` (nothing after the dot), while omitting --reason gave reason
 *    "memory manager". So a blank value produced a stored exemption with no readable reason although the usage says
 *    "(default reason: memory manager)".
 * Fix (scripts/cli.mjs case 'exempt' only, + comment): `const rawReason = flag('reason'); const reason =
 * rawReason === undefined || rawReason.trim() === '' ? 'memory manager' : rawReason;` — a value whose trim() is empty
 * uses the same default as an omitted --reason; non-blank reasons are still stored verbatim (never trimmed).
 * Nothing else changed: session guard (r189/r192), listing, --allow and the store methods untouched.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const USAGE = 'usage: dsh-loci exempt [--session <id>] [--allow] [--reason <text>] [--json] [--home <dir>]';
const DEFAULT_REASON = 'memory manager';
const THREE_LINES = (id) =>
  `${id} will never receive a memory section\nuse --allow to lift it; the section is empty for this session either way,\nbut the tools (loci_search, loci_get) still work — reading is not being shaped.\n`;

function withHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r193-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: home },
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return run;
}
const parse = (r) => {
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, '');
  return JSON.parse(r.stdout);
};

test('exempt stores the default reason for every blank --reason value and lists it readably', (t) => {
  const run = withHome(t);
  const blanks = [
    ['r193-empty', ''],
    ['r193-spaces', '   '],
    ['r193-tab', '\t'],
    ['r193-mixed', ' \t \n '],
  ];
  for (const [id, reason] of blanks) {
    const r = parse(run('exempt', '--session', id, '--reason', reason, '--json'));
    assert.deepEqual(r, { session_id: id, exempt: true, reason: DEFAULT_REASON }, JSON.stringify(reason));
    // plain mode is unchanged (it never printed the reason and still succeeds)
    const plain = run('exempt', '--session', id, '--reason', reason);
    assert.equal(plain.status, 0, plain.stderr);
    assert.equal(plain.stderr, '');
    assert.equal(plain.stdout, THREE_LINES(id));
  }
  // the plain listing shows a readable reason on every row (no "id · " with nothing after the dot)
  assert.equal(
    run('exempt').stdout,
    '  r193-empty · memory manager\n  r193-spaces · memory manager\n  r193-tab · memory manager\n  r193-mixed · memory manager\n',
  );
  // and the JSON listing carries the same default reason
  const rows = parse(run('exempt', '--json'));
  assert.deepEqual(rows.map((row) => [row.session_id, row.reason]), blanks.map(([id]) => [id, DEFAULT_REASON]));
  // lifting still works and reports as before
  assert.deepEqual(parse(run('exempt', '--session', 'r193-empty', '--allow', '--json')), { session_id: 'r193-empty', exempt: false, removed: true });
  assert.equal(run('exempt', '--session', 'r193-empty', '--allow').stdout, 'r193-empty was not exempt\n');
});

test('non-blank reasons are still stored verbatim (never trimmed) and a later blank reason resets to the default', (t) => {
  const run = withHome(t);
  assert.deepEqual(parse(run('exempt', '--session', 'r193-a', '--reason', 'why not', '--json')), { session_id: 'r193-a', exempt: true, reason: 'why not' });
  assert.deepEqual(parse(run('exempt', '--session', 'r193-b', '--reason', ' why not ', '--json')), { session_id: 'r193-b', exempt: true, reason: ' why not ' });
  assert.deepEqual(parse(run('exempt', '--session', 'r193-c', '--reason', '审计用', '--json')), { session_id: 'r193-c', exempt: true, reason: '审计用' });
  assert.deepEqual(parse(run('exempt', '--session', 'r193-d', '--json')), { session_id: 'r193-d', exempt: true, reason: DEFAULT_REASON });
  let rows = parse(run('exempt', '--json'));
  assert.deepEqual(rows.map((row) => [row.session_id, row.reason]), [
    ['r193-a', 'why not'],
    ['r193-b', ' why not '],
    ['r193-c', '审计用'],
    ['r193-d', DEFAULT_REASON],
  ]);
  // re-exempting an existing row with a blank reason replaces the old reason with the default (last write wins)
  assert.deepEqual(parse(run('exempt', '--session', 'r193-a', '--reason', '  ', '--json')), { session_id: 'r193-a', exempt: true, reason: DEFAULT_REASON });
  rows = parse(run('exempt', '--json'));
  assert.deepEqual(rows.map((row) => [row.session_id, row.reason]), [
    ['r193-a', DEFAULT_REASON],
    ['r193-b', ' why not '],
    ['r193-c', '审计用'],
    ['r193-d', DEFAULT_REASON],
  ]);
  // the r192 contract still holds: blank session ids are refused before anything is stored
  const refused = run('exempt', '--session', '   ', '--reason', '', '--json');
  assert.equal(refused.status, 2);
  assert.equal(refused.stdout, '');
  assert.equal(refused.stderr, `exempt: option --session needs a value\n${USAGE}\n`);
  // r155 contract: --reason without a value is still a usage error
  const missing = run('exempt', '--session', 'r193-a', '--reason');
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');
  assert.equal(missing.stderr, `exempt: option --reason needs a value\n${USAGE}\n`);
});

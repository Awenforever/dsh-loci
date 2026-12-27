import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 192 (8.6.142) — `dsh-loci exempt`: a whitespace-only `--session` value is refused like an empty one.
 *
 * Observed on the 8.6.141 source (probe-exempt-blank-r192.mjs, throwaway --home + DSH_HOME, cleanup removed, 15 lines):
 *  - `exempt --session '   '` exited 0 and printed "    will never receive a memory section…"; `--json` returned
 *    {session_id:"   ", exempt:true, reason:"memory manager"}; `--session '\t'` and `--session ' \t '` did the same;
 *    `--allow` with a blank id printed "may be injected again" / "was not exempt" (exit 0).
 *  - The stored row can never match a conversation: injectionExemptReason(sessionId) compares the stored id with
 *    `session.id` by exact string equality and a real session id is never whitespace-only. So the CLI reported a
 *    success (and wrote a permanent-looking row) for an exemption that can never apply.
 * Fix (scripts/cli.mjs case 'exempt' only): the empty-string guard now refuses any string whose trim() is empty —
 * same message, same usage line, exit 2, stdout empty, before the store opens — for setting and lifting alike.
 * Non-blank ids are still stored verbatim (never trimmed); '' refusal is the r189 contract and still holds.
 * 8.6.172 (round 221): the human set/allow messages and the listing now fold the session id and reason with titleLine
 * (single-line labels; a newline in operator-supplied text cannot forge extra lines). Stored ids stay verbatim,
 * --json keeps them raw and lookup still uses the exact id; only the human stdout expectations below are updated.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const USAGE = 'usage: dsh-loci exempt [--session <id>] [--allow] [--reason <text>] [--json] [--home <dir>]';
const REFUSED = `exempt: option --session needs a value\n${USAGE}\n`;

function withHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r192-'));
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

test('exempt refuses every whitespace-only --session value (spaces, tab, mixed) with exit 2 and claims nothing', (t) => {
  const run = withHome(t);
  // an existing real exemption must survive every refused call untouched
  const set = run('exempt', '--session', 'r192-keep', '--reason', 'keep me');
  assert.equal(set.status, 0, set.stderr);
  const before = parse(run('exempt', '--json'));
  assert.deepEqual(before.map((row) => [row.session_id, row.reason]), [['r192-keep', 'keep me']]);

  for (const blank of ['   ', '\t', ' \t ', ' \n ', '  \r\n ']) {
    for (const extra of [[], ['--json'], ['--allow'], ['--allow', '--json']]) {
      const r = run('exempt', '--session', blank, ...extra);
      assert.equal(r.status, 2, `${JSON.stringify(blank)} ${JSON.stringify(extra)}`);
      assert.equal(r.stdout, '', `nothing on stdout for ${JSON.stringify(blank)} ${JSON.stringify(extra)} (no false success claim)`);
      assert.equal(r.stderr, REFUSED, JSON.stringify(blank) + ' ' + JSON.stringify(extra));
    }
  }
  // no whitespace row was written, and the existing exemption is intact
  const after = parse(run('exempt', '--json'));
  assert.deepEqual(after.map((row) => [row.session_id, row.reason]), [['r192-keep', 'keep me']]);
  // the r189 contract for the truly empty value still holds (set, list, lift)
  for (const extra of [[], ['--json'], ['--allow'], ['--allow', '--json']]) {
    const r = run('exempt', '--session', '', ...extra);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, '');
    assert.equal(r.stderr, REFUSED);
  }
  // empty --reason value is still stored verbatim as before (not part of this fix)
  const kept = parse(run('exempt', '--json'));
  assert.equal(kept.length, 1);
});

test('non-blank ids are still accepted verbatim (not trimmed) and the normal set / list / lift flow is unchanged', (t) => {
  const run = withHome(t);
  // an id with surrounding spaces contains a non-blank character: accepted as written
  const spaced = run('exempt', '--session', ' r192-spaced ');
  assert.equal(spaced.status, 0, spaced.stderr);
  assert.equal(spaced.stderr, '');
  // 8.6.172: the human label folds surrounding/repeated spaces (the stored id and --json stay verbatim, see below).
  assert.equal(
    spaced.stdout,
    'r192-spaced will never receive a memory section\nuse --allow to lift it; the section is empty for this session either way,\nbut the tools (loci_search, loci_get) still work — reading is not being shaped.\n',
  );
  // normal id + JSON shape unchanged
  assert.deepEqual(parse(run('exempt', '--session', 'r192-a', '--json')), { session_id: 'r192-a', exempt: true, reason: 'memory manager' });
  assert.deepEqual(parse(run('exempt', '--session', 'r192-b', '--reason', 'why not', '--json')), { session_id: 'r192-b', exempt: true, reason: 'why not' });
  const listed = parse(run('exempt', '--json'));
  assert.deepEqual(listed.map((row) => [row.session_id, row.reason]), [[' r192-spaced ', 'memory manager'], ['r192-a', 'memory manager'], ['r192-b', 'why not']]);
  // lift with the exact spaced id works; lifting it again reports not exempt
  assert.equal(run('exempt', '--session', ' r192-spaced ', '--allow').stdout, 'r192-spaced may be injected again\n');
  assert.deepEqual(parse(run('exempt', '--session', ' r192-spaced ', '--allow', '--json')), { session_id: ' r192-spaced ', exempt: false, removed: false });
  assert.deepEqual(parse(run('exempt', '--session', 'r192-a', '--allow', '--json')), { session_id: 'r192-a', exempt: false, removed: true });
  assert.equal(run('exempt', '--session', 'r192-b', '--allow').stdout, 'r192-b may be injected again\n');
  assert.equal(run('exempt').stdout, 'no session is exempt from injection\n');
  assert.deepEqual(parse(run('exempt', '--json')), []);
});

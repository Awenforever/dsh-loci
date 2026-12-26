import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * Round 189 (8.6.139) — `dsh-loci exempt`:
 *
 * Observed on the 8.6.138 source (probe-exempt-json-r189.mjs, throwaway --home + DSH_HOME):
 *  - `exempt --json` listed rows as JSON, but the two mutation paths ignored the advertised `[--json]` flag:
 *    `exempt --session probe-s2 --reason 'r189 probe' --json` printed "probe-s2 will never receive a memory section…"
 *    and `exempt --session probe-s1 --allow --json` printed "probe-s1 may be injected again" (not JSON).
 *  - `exempt --session ''` exited 0 and printed " will never receive a memory section…" although the store's
 *    empty-id guard wrote nothing and `exempt --json` was still `[]`; `--allow --json` likewise printed
 *    " was not exempt" with exit 0. A false success for an id that was never exempted.
 *
 * Fix (scripts/cli.mjs case 'exempt' only):
 *  - mutation paths emit JSON when --json is given, using the listing's field names: setting →
 *    `{session_id, exempt:true, reason}`; lifting → `{session_id, exempt:false, removed}`; human text unchanged.
 *  - an empty `--session` value is refused before the store opens: `exempt: option --session needs a value` + the
 *    usage line on stderr, exit 2, stdout empty (same wording as a missing value).
 * Both tests spawn the CLI with an explicit throwaway --home and DSH_HOME (never the default home).
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const USAGE = 'usage: dsh-loci exempt [--session <id>] [--allow] [--reason <text>] [--json] [--home <dir>]';
const SET_TEXT = (id) =>
  `${id} will never receive a memory section\nuse --allow to lift it; the section is empty for this session either way,\nbut the tools (loci_search, loci_get) still work — reading is not being shaped.\n`;

function withHome(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-r189-'));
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
  assert.ok(r.stdout.endsWith('\n'));
  return JSON.parse(r.stdout);
};

test('exempt --json: mutations emit structured JSON with the listing field names; human text is unchanged', (t) => {
  const run = withHome(t);
  assert.deepEqual(parse(run('exempt', '--json')), [], 'empty listing is still []');
  assert.equal(run('exempt').stdout, 'no session is exempt from injection\n');

  // Human mode: exact same three lines and nothing on stdout besides them.
  const plainSet = run('exempt', '--session', 'r189-s1');
  assert.equal(plainSet.status, 0);
  assert.equal(plainSet.stderr, '');
  assert.equal(plainSet.stdout, SET_TEXT('r189-s1'));
  let listed = parse(run('exempt', '--json'));
  assert.equal(listed.length, 1);
  assert.equal(listed[0].session_id, 'r189-s1');
  assert.equal(listed[0].reason, 'memory manager');
  assert.equal(typeof listed[0].created_at, 'number');

  // --json set with an explicit reason: JSON object, not human text.
  const setJson = run('exempt', '--session', 'r189-s2', '--reason', 'r189 probe', '--json');
  assert.deepEqual(parse(setJson), { session_id: 'r189-s2', exempt: true, reason: 'r189 probe' });
  assert.ok(!setJson.stdout.includes('will never receive'), 'no human prose inside JSON');
  // --json set without --reason uses the documented default, and re-setting updates the stored reason.
  assert.deepEqual(parse(run('exempt', '--session', 'r189-s3', '--json')), { session_id: 'r189-s3', exempt: true, reason: 'memory manager' });
  assert.deepEqual(parse(run('exempt', '--session', 'r189-s3', '--reason', 'renamed', '--json')), { session_id: 'r189-s3', exempt: true, reason: 'renamed' });
  listed = parse(run('exempt', '--json'));
  assert.deepEqual(listed.map((row) => [row.session_id, row.reason]), [['r189-s1', 'memory manager'], ['r189-s2', 'r189 probe'], ['r189-s3', 'renamed']]);

  // --json lift: removed true then false for a session that was not exempt; stored state follows.
  assert.deepEqual(parse(run('exempt', '--session', 'r189-s1', '--allow', '--json')), { session_id: 'r189-s1', exempt: false, removed: true });
  assert.deepEqual(parse(run('exempt', '--session', 'r189-s1', '--allow', '--json')), { session_id: 'r189-s1', exempt: false, removed: false });
  assert.deepEqual(parse(run('exempt', '--session', 'never-existed', '--allow', '--json')), { session_id: 'never-existed', exempt: false, removed: false });
  listed = parse(run('exempt', '--json'));
  assert.deepEqual(listed.map((row) => row.session_id), ['r189-s2', 'r189-s3']);

  // Human lift text unchanged (both outcomes).
  assert.equal(run('exempt', '--session', 'r189-s2', '--allow').stdout, 'r189-s2 may be injected again\n');
  assert.equal(run('exempt', '--session', 'r189-s2', '--allow').stdout, 'r189-s2 was not exempt\n');
  // Human listing format unchanged (two leading spaces, middot separator).
  assert.equal(run('exempt').stdout, '  r189-s3 · renamed\n');
  assert.deepEqual(parse(run('exempt', '--session', 'r189-s3', '--allow', '--json')), { session_id: 'r189-s3', exempt: false, removed: true });
  assert.equal(run('exempt').stdout, 'no session is exempt from injection\n');
});

test("exempt with an empty --session value is refused with exit 2 and claims nothing (it used to print a false success)", (t) => {
  const run = withHome(t);
  assert.equal(run('exempt', '--session', 'r189-keep', '--reason', 'keep me').status, 0);
  for (const args of [
    ['exempt', '--session', ''],
    ['exempt', '--session', '', '--json'],
    ['exempt', '--session', '', '--allow'],
    ['exempt', '--session', '', '--allow', '--json'],
  ]) {
    const r = run(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.equal(r.stdout, '', `nothing on stdout for ${JSON.stringify(args)} (no false success claim)`);
    assert.equal(r.stderr, `exempt: option --session needs a value\n${USAGE}\n`, JSON.stringify(args));
  }
  // A refused call neither exempted nor lifted anything: the existing row is intact and no empty-id row exists.
  const listed = parse(run('exempt', '--json'));
  assert.deepEqual(listed.map((row) => [row.session_id, row.reason]), [['r189-keep', 'keep me']]);
  // The old wording for a genuinely missing value is unchanged (r155 contract).
  const missing = run('exempt', '--session', '--allow');
  assert.equal(missing.status, 2);
  assert.equal(missing.stdout, '');
  assert.ok(missing.stderr.startsWith('exempt: option --session needs a value\n'), 'missing value still refused with the same message');
});

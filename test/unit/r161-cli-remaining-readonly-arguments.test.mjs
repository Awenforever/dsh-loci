import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 161 (8.6.114) — CLI argument hygiene part 4: the remaining read-only / lab commands.
 *   verify-audit      only --last N / --json / --home <dir>; an explicit --last must be a positive whole number
 *   verify-preview    only --json / --home <dir>
 *   journal           only --days=<n> (equals form; malformed values keep the historical fallback to 7 days), --json, --home <dir>
 *   semantic-verify-assets  only --model-root / --runtime-dir / --weights-dir / --home + switches --heavy / --json
 *   semantic-detect   only --text / --text-file / --runtime-dir / --model-root / --weights-dir / --home + switches
 *                     --full-verify / --no-verify / --json; the two verify switches contradict each other
 *   semantic-search   positional query words allowed; value options once each; switches --all / --full-verify /
 *                     --no-verify / --json; the two verify switches contradict each other; an explicit --limit must be a
 *                     positive whole number (values above 50 keep the historical clamp to 50)
 * Anything else is refused BEFORE the store is opened or any file/runtime/asset is touched:
 *   <command>: unexpected argument <token> | option --<name> needs a value | option --<name> given more than once
 *   (+ verify-audit: --last must be a whole number >= 1; semantic-detect / semantic-search: pass either --full-verify
 *    or --no-verify, not both; semantic-search: --limit must be a whole number >= 1 / --mode must be 'hybrid' or
 *    'semantic'; journal: option --days takes the form --days=<n> / option --days=<n> given more than once)
 * followed by that command's usage line, exit 2, nothing on stdout. `verify-run` is verifyCmd's policy-check entry and
 * stays untouched on purpose.
 */
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const UA = 'usage: dsh-loci verify-audit [--last N] [--json] [--home <dir>]';
const VP = 'usage: dsh-loci verify-preview [--json] [--home <dir>]';
const JU = 'usage: dsh-loci journal [--days=N] [--json] [--home <dir>]';
const SVA = 'usage: dsh-loci semantic-verify-assets --model-root <dir> --runtime-dir <dir> [--weights-dir <dir>] [--heavy] [--json] [--home <dir>]';
const SD = 'usage: dsh-loci semantic-detect --text "<text>" | --text-file <path> [--model-root <dir>] [--runtime-dir <dir>] [--weights-dir <dir>] [--full-verify | --no-verify] [--json] [--home <dir>]';
const SS = 'usage: dsh-loci semantic-search --query "<text>" [--mode hybrid|semantic] [--limit N] [--all] [--cache <file>] [--full-verify | --no-verify] [--json] [--home <dir>] [--runtime-dir <dir>] [--model-root <dir>] [--weights-dir <dir>]';
const runRaw = (args, cwd, env) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000, cwd, env: env ?? { ...process.env, DSH_HOME: cwd } });
// Every call carries a throwaway --home so nothing can fall through to the default home (live store).
const runIn = (home, args) => runRaw([...args, '--home', home], home);
const refused = (r, expected) => {
  assert.equal(r.status, 2, `exit 2; got ${r.status}; stderr ${String(r.stderr).slice(0, 200)}`);
  assert.equal(r.stdout, '', 'nothing on stdout');
  assert.equal(r.stderr, expected + '\n', 'exact stderr');
};
const p = (cmd, message, usage) => `${cmd}: ${message}\n${usage}`;

test('verify-audit / verify-preview / journal / semantic-verify-assets / semantic-detect / semantic-search refuse unknown options, missing values, duplicate value options, contradictory switches and stray words on a fresh home before opening the store', (t) => {
  const fresh = mkdtempSync(join(tmpdir(), 'loci-r161-fresh-'));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  const cases = [
    // ---- verify-audit ----
    [['verify-audit', '--bogus'], p('verify-audit', 'unexpected argument --bogus', UA)],
    [['verify-audit', '--lst', '5'], p('verify-audit', 'unexpected argument --lst', UA)],
    [['verify-audit', '--last=5'], p('verify-audit', 'unexpected argument --last=5', UA)],
    [['verify-audit', 'extra'], p('verify-audit', 'unexpected argument extra', UA)],
    [['verify-audit', '--last'], p('verify-audit', 'option --last needs a value', UA)],
    [['verify-audit', '--last', '--json'], p('verify-audit', 'option --last needs a value', UA)],
    [['verify-audit', '--last', '3', '--last', '4'], p('verify-audit', 'option --last given more than once', UA)],
    [['verify-audit', '--last', 'abc'], p('verify-audit', '--last must be a whole number >= 1', UA)],
    [['verify-audit', '--last', '0'], p('verify-audit', '--last must be a whole number >= 1', UA)],
    [['verify-audit', '--last', '-1'], p('verify-audit', '--last must be a whole number >= 1', UA)],
    [['verify-audit', '--last', '1.5'], p('verify-audit', '--last must be a whole number >= 1', UA)],
    // ---- verify-preview ----
    [['verify-preview', '--bogus'], p('verify-preview', 'unexpected argument --bogus', VP)],
    [['verify-preview', 'extra'], p('verify-preview', 'unexpected argument extra', VP)],
    [['verify-preview', '--json=true'], p('verify-preview', 'unexpected argument --json=true', VP)],
    [['verify-preview', '--home'], p('verify-preview', 'option --home needs a value', VP)],
    [['verify-preview', '--home', fresh], p('verify-preview', 'option --home given more than once', VP)],
    // ---- journal ----
    [['journal', '--bogus'], p('journal', 'unexpected argument --bogus', JU)],
    [['journal', '--all'], p('journal', 'unexpected argument --all', JU)],
    [['journal', 'extra'], p('journal', 'unexpected argument extra', JU)],
    [['journal', '--day=30'], p('journal', 'unexpected argument --day=30', JU)],
    [['journal', '--json=true'], p('journal', 'unexpected argument --json=true', JU)],
    [['journal', '--days'], p('journal', 'option --days takes the form --days=<n>', JU)],
    [['journal', '--days', '30'], p('journal', 'option --days takes the form --days=<n>', JU)],
    [['journal', '--days=1', '--days=2'], p('journal', 'option --days=<n> given more than once', JU)],
    [['journal', '--days=30', '--days=30'], p('journal', 'option --days=<n> given more than once', JU)],
    [['journal', '--home'], p('journal', 'option --home needs a value', JU)],
    [['journal', '--home', fresh], p('journal', 'option --home given more than once', JU)],
    // ---- semantic-verify-assets ----
    [['semantic-verify-assets', '--bogus'], p('semantic-verify-assets', 'unexpected argument --bogus', SVA)],
    [['semantic-verify-assets', 'extra'], p('semantic-verify-assets', 'unexpected argument extra', SVA)],
    [['semantic-verify-assets', '--heavy=1'], p('semantic-verify-assets', 'unexpected argument --heavy=1', SVA)],
    [['semantic-verify-assets', '--model-root', 'a', '--model-root', 'b'], p('semantic-verify-assets', 'option --model-root given more than once', SVA)],
    [['semantic-verify-assets', '--weights-dir'], p('semantic-verify-assets', 'option --weights-dir needs a value', SVA)],
    [['semantic-verify-assets', '--weights-dir', '--heavy'], p('semantic-verify-assets', 'option --weights-dir needs a value', SVA)],
    // ---- semantic-detect ----
    [['semantic-detect', '--text', 'hi', '--bogus'], p('semantic-detect', 'unexpected argument --bogus', SD)],
    [['semantic-detect', '--text', 'hi', 'extra'], p('semantic-detect', 'unexpected argument extra', SD)],
    [['semantic-detect', '--text', 'hi', '--full-verfy'], p('semantic-detect', 'unexpected argument --full-verfy', SD)],
    [['semantic-detect', '--text'], p('semantic-detect', 'option --text needs a value', SD)],
    [['semantic-detect', '--text', '--json'], p('semantic-detect', 'option --text needs a value', SD)],
    [['semantic-detect', '--text', 'a', '--text', 'b'], p('semantic-detect', 'option --text given more than once', SD)],
    [['semantic-detect', '--text-file', 'a', '--text-file', 'b'], p('semantic-detect', 'option --text-file given more than once', SD)],
    [['semantic-detect', '--text', 'hi', '--full-verify', '--no-verify'], p('semantic-detect', 'pass either --full-verify or --no-verify, not both', SD)],
    // ---- semantic-search ----
    [['semantic-search', '--query', 'x', '--bogus'], p('semantic-search', 'unexpected argument --bogus', SS)],
    [['semantic-search', '--query', 'x', '--mode=semantic'], p('semantic-search', 'unexpected argument --mode=semantic', SS)],
    [['semantic-search', '--query', 'x', '--limit=5'], p('semantic-search', 'unexpected argument --limit=5', SS)],
    [['semantic-search', '--query'], p('semantic-search', 'option --query needs a value', SS)],
    [['semantic-search', '--query', 'x', '--limit'], p('semantic-search', 'option --limit needs a value', SS)],
    [['semantic-search', '--query', 'a', '--query', 'b'], p('semantic-search', 'option --query given more than once', SS)],
    [['semantic-search', '--query', 'x', '--limit', '2', '--limit', '3'], p('semantic-search', 'option --limit given more than once', SS)],
    [['semantic-search', '--query', 'x', '--full-verify', '--no-verify'], p('semantic-search', 'pass either --full-verify or --no-verify, not both', SS)],
    [['semantic-search', '--query', 'x', '--limit', 'abc'], p('semantic-search', '--limit must be a whole number >= 1', SS)],
    [['semantic-search', '--query', 'x', '--limit', '0'], p('semantic-search', '--limit must be a whole number >= 1', SS)],
    [['semantic-search', '--query', 'x', '--limit', '1.5'], p('semantic-search', '--limit must be a whole number >= 1', SS)],
    [['semantic-search', '--query', 'x', '--limit', '-3'], p('semantic-search', '--limit must be a whole number >= 1', SS)],
    [['semantic-search', '--query', 'x', '--mode', 'nonsense'], p('semantic-search', "--mode must be 'hybrid' or 'semantic'", SS)],
  ];
  for (const [args, expected] of cases) refused(runIn(fresh, args), expected);
  // missing query: the usage line alone (historical shape, now the fuller usage)
  refused(runIn(fresh, ['semantic-search', '--json']), SS);
  // every refusal happened before any store work
  assert.equal(existsSync(join(fresh, 'memory')), false, 'no refused invocation may create the memory directory of the fresh home');

  // valid-looking semantic-* calls reach real work instead of being refused by the parser (missing assets -> exit 1,
  // never exit 2 and never a parser problem line). semantic-search with zero rows returns early before any runtime.
  const okHome = mkdtempSync(join(tmpdir(), 'loci-r161-ok-'));
  t.after(() => rmSync(okHome, { recursive: true, force: true }));
  const sva = runIn(okHome, ['semantic-verify-assets', '--model-root', join(okHome, 'model'), '--runtime-dir', join(okHome, 'rt'), '--weights-dir', join(okHome, 'w'), '--heavy', '--json']);
  assert.equal(sva.status, 1, 'missing assets report FAILED (exit 1), not a parser refusal');
  const svaReport = JSON.parse(sva.stdout);
  assert.equal(svaReport.ok, false);
  assert.ok(Array.isArray(svaReport.checked));
  const sd = runIn(okHome, ['semantic-detect', '--text', 'r161 hello', '--full-verify', '--json', '--runtime-dir', join(okHome, 'rt'), '--model-root', join(okHome, 'model')]);
  assert.equal(sd.status, 1, 'missing runtime/model -> unavailable (exit 1), not a parser refusal');
  const sdReport = JSON.parse(sd.stdout);
  assert.equal(sdReport.executed, false);
  assert.equal(typeof sdReport.error, 'string');
  const ss1 = runIn(okHome, ['semantic-search', '--query', 'hello', '--mode', 'semantic', '--limit', '5', '--full-verify', '--all', '--json']);
  assert.equal(ss1.status, 0, ss1.stderr);
  const p1 = JSON.parse(ss1.stdout);
  assert.equal(p1.mode, 'semantic');
  assert.equal(p1.returned, 0);
  assert.equal(p1.candidates, 0);
  const ss2 = runIn(okHome, ['semantic-search', 'alpha', 'beta', '--limit', '999', '--no-verify', '--json']);
  assert.equal(ss2.status, 0, ss2.stderr);
  const p2 = JSON.parse(ss2.stdout);
  assert.equal(p2.mode, 'hybrid');
  assert.equal(p2.returned, 0);
  const ss3 = runIn(okHome, ['semantic-search', '--query', 'hi', '--mode', 'semantic', '--cache', join(okHome, 'cache.bin'), '--runtime-dir', join(okHome, 'rt'), '--model-root', join(okHome, 'model'), '--weights-dir', join(okHome, 'w'), '--json', '--json']);
  assert.equal(ss3.status, 0, ss3.stderr);
  assert.equal(JSON.parse(ss3.stdout).mode, 'semantic');
});

test('accepted forms still work on a fixture store: journal --json / --days=abc fallback / --days=1 / repeated --json; verify-audit default and --last N; verify-preview --json and human output', (t) => {
  const opened = openTestStore(t);
  const { home, store } = opened;
  const s = opened.scopes;
  store.write({
    scope: 'workspace', scopeKey: s.workspace, scopeLabel: s.labels.workspace, class: 'episode', trustSource: 'tool',
    title: 'r161 journal note', body: 'r161 journal body text.', evidence: { quote: 'r161 q' }, status: 'active',
  });
  // journal: --json keeps its report shape; --days=abc still falls back to the 7-day window; --days=1 and repeated
  // --json are accepted; human output still prints the title.
  const j = runIn(home, ['journal', '--json']);
  assert.equal(j.status, 0, j.stderr);
  const jr = JSON.parse(j.stdout);
  assert.deepEqual(Object.keys(jr).sort(), ['archived', 'muNow', 'rows', 'withheld']);
  assert.equal(jr.rows.some((row) => row.title === 'r161 journal note'), true);
  const badDays = runIn(home, ['journal', '--days=abc']);
  assert.equal(badDays.status, 0, badDays.stderr);
  assert.match(badDays.stdout, /最近 7 天记了什么/);
  const oneDay = runIn(home, ['journal', '--days=1', '--json']);
  assert.equal(oneDay.status, 0, oneDay.stderr);
  assert.equal(JSON.parse(oneDay.stdout).rows.some((row) => row.title === 'r161 journal note'), true);
  const repeated = runIn(home, ['journal', '--json', '--json', '--days=2', '--days=2']);
  // duplicate --days is refused even though --json repeats harmlessly
  assert.equal(repeated.status, 2);
  assert.equal(repeated.stderr, p('journal', 'option --days=<n> given more than once', JU) + '\n');
  const repeatedJson = runIn(home, ['journal', '--json', '--json']);
  assert.equal(repeatedJson.status, 0, repeatedJson.stderr);
  const human = runIn(home, ['journal']);
  assert.equal(human.status, 0, human.stderr);
  assert.ok(human.stdout.includes('r161 journal note'));

  // verify-audit: no audit log yet -> exit 0, empty records, file path named verify-audit.jsonl; --last N accepted
  const va = runIn(home, ['verify-audit', '--json']);
  assert.equal(va.status, 0, va.stderr);
  const var1 = JSON.parse(va.stdout);
  assert.equal(var1.total, 0);
  assert.equal(var1.shown, 0);
  assert.deepEqual(var1.records, []);
  assert.ok(var1.file.endsWith('verify-audit.jsonl'));
  const vaLast = runIn(home, ['verify-audit', '--last', '3', '--json', '--json']);
  assert.equal(vaLast.status, 0, vaLast.stderr);
  assert.equal(JSON.parse(vaLast.stdout).shown, 0);
  const vaHuman = runIn(home, ['verify-audit']);
  assert.equal(vaHuman.status, 0, vaHuman.stderr);
  assert.ok(vaHuman.stdout.includes('no verifyCmd audit records'));

  // verify-preview: read-only static preview, JSON and human forms, repeated --json harmless
  const vp = runIn(home, ['verify-preview', '--json', '--json']);
  assert.equal(vp.status, 0, vp.stderr);
  const pr = JSON.parse(vp.stdout);
  assert.equal(typeof pr.total, 'number');
  const vpH = runIn(home, ['verify-preview']);
  assert.equal(vpH.status, 0, vpH.stderr);
  assert.ok(vpH.stdout.includes('READ-ONLY, NO COMMAND EXECUTED'));
  assert.ok(vpH.stdout.includes('NOTE: static preview only'));
});

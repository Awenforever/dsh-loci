import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 160 (8.6.113) — CLI argument hygiene part 3: `boundary-op` (a MUTATING command: the boundary algebra that
 * synthesizes / splits / relaxes / tightens / merges / resolves / retires boundary memories) and `procedure-tree`
 * (the read-only procedure forest listing).
 *
 * boundary-op used to ignore any unknown `--flag`, so `boundary-op relax --input … --dry-run` applied the move for
 * real; a second `--input` / `--reason` was silently dropped; `--input --json` consumed the next flag as the value
 * and surfaced a JSON parse error. It now accepts exactly one operation word plus --input <json|-> / --input-file
 * <path> (at most once), --reason <text> (at most once), --home <dir> (at most once, global) and the repeatable --json
 * switch. Anything else is refused BEFORE the store is opened or any payload is read:
 *   boundary-op: unexpected argument <token>
 *   boundary-op: option --<name> needs a value
 *   boundary-op: option --<name> given more than once
 * followed by the usage line, exit 2, nothing on stdout. Zero operation words still print the usage line alone; an
 * unknown operation word keeps `usage` then `unknown boundary operation: <op>` (historical order).
 *
 * procedure-tree used to ignore every token it did not know (`--bogus` silently listed the forest). It takes no
 * positional words and only --json (repeatable switch) / --home <dir> (at most once); anything else is refused before
 * the store opens with `procedure-tree: …` + `usage: dsh-loci procedure-tree [--json] [--home <dir>]`.
 */
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const B_USAGE = "usage: dsh-loci boundary-op <synthesize|split|relax|tighten|merge|resolve|retire> --input '<json>' | --input-file <path> | --input - [--reason '<text>'] [--json]";
const PT_USAGE = 'usage: dsh-loci procedure-tree [--json] [--home <dir>]';
const runRaw = (args, options = {}) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000, ...options });
// Every call in this file carries --home <throwaway> so nothing can fall through to the default home (live store).
const runIn = (home, args) => runRaw([...args, '--home', home], { cwd: home });
const refused = (r, expected) => {
  assert.equal(r.status, 2, `exit 2; got ${r.status}; stderr ${String(r.stderr).slice(0, 200)}`);
  assert.equal(r.stdout, '', 'nothing on stdout');
  assert.equal(r.stderr, expected + '\n', 'exact stderr');
};
const bProblem = (message) => `boundary-op: ${message}\n${B_USAGE}`;
const ptProblem = (message) => `procedure-tree: ${message}\n${PT_USAGE}`;

function boundaryFixture(t) {
  const opened = openTestStore(t);
  const s = opened.scopes;
  const make = (title) => opened.store.write({
    scope: 'workspace', scopeKey: s.workspace, scopeLabel: s.labels.workspace, class: 'boundary', trustSource: 'tool',
    title, body: 'Ask the operator before any production write; this is the r160 boundary-op fixture.',
    whenCondition: 'must not write production without operator approval', strength: 'hard', evidence: { quote: 'observed in a test' },
    status: 'active',
  }).entry;
  const b1 = make('r160 boundary one');
  const b2 = make('r160 boundary two');
  return { ...opened, b1, b2 };
}
const strengthOf = (store, id) => store.get(id).entry.strength;

test('boundary-op refuses unknown options, missing values, duplicate value options and stray positional words on a fresh home before opening the store; zero ops prints usage alone and an unknown op keeps the historical two-line error', (t) => {
  const fresh = mkdtempSync(join(tmpdir(), 'loci-r160-fresh-'));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  const payload = JSON.stringify({ id: 'm_x', strength: 'soft', reason: 'r160' });
  const cases = [
    // the real footgun: a dry-run typo used to apply the move
    [['boundary-op', 'relax', '--dry-run', '--input', payload], bProblem('unexpected argument --dry-run')],
    [['boundary-op', 'relax', '--input', payload, '--bogus'], bProblem('unexpected argument --bogus')],
    [['boundary-op', 'relax', '--input', payload, '--reasn', 'why'], bProblem('unexpected argument --reasn')],
    [['boundary-op', 'relax', '--input', payload, '--dry-run=true'], bProblem('unexpected argument --dry-run=true')],
    [['boundary-op', 'relax', '--inputfile', 'x.json'], bProblem('unexpected argument --inputfile')],
    [['boundary-op', 'relax', '--input=payload'], bProblem('unexpected argument --input=payload')],
    // missing values: the next flag is never eaten as a value
    [['boundary-op', 'relax', '--input'], bProblem('option --input needs a value')],
    [['boundary-op', 'relax', '--input', '--json'], bProblem('option --input needs a value')],
    [['boundary-op', 'relax', '--input', payload, '--reason'], bProblem('option --reason needs a value')],
    [['boundary-op', 'relax', '--input', payload, '--reason', '--json'], bProblem('option --reason needs a value')],
    [['boundary-op', 'relax', '--input', payload, '--input-file'], bProblem('option --input-file needs a value')],
    // duplicate value options: the first used to win silently
    [['boundary-op', 'relax', '--input', payload, '--input', payload], bProblem('option --input given more than once')],
    [['boundary-op', 'relax', '--input', payload, '--reason', 'a', '--reason', 'b'], bProblem('option --reason given more than once')],
    [['boundary-op', 'relax', '--input', payload, '--input-file', 'x.json'], null],
    // extra positional words after a valid op
    [['boundary-op', 'relax', 'tighten', '--input', payload], bProblem('unexpected argument tighten')],
    [['boundary-op', 'synthesize', '--input', payload, 'extra'], bProblem('unexpected argument extra')],
  ];
  for (const [args, expected] of cases) {
    if (expected === null) continue;
    refused(runIn(fresh, args), expected);
  }
  // --home oddities: missing value on the second --home, duplicate --home, and --home value never eaten by a missing one
  refused(runIn(fresh, ['boundary-op', 'relax', '--input', payload, '--home']), bProblem('option --home needs a value'));
  refused(runIn(fresh, ['boundary-op', 'relax', '--input', payload, '--home', fresh]), bProblem('option --home given more than once'));
  refused(runIn(fresh, ['boundary-op', '--input', payload, '--home']), bProblem('option --home needs a value'));
  // zero operation words: the usage line alone, exit 2 (historical)
  refused(runIn(fresh, ['boundary-op', '--input', payload, '--json']), B_USAGE);
  // an unknown operation word: usage first, then the historical message (exit 2)
  const unknown = runIn(fresh, ['boundary-op', 'explode', '--input', payload]);
  assert.equal(unknown.status, 2);
  assert.equal(unknown.stdout, '');
  assert.equal(unknown.stderr, `${B_USAGE}\nunknown boundary operation: explode\n`);
  // procedure-tree on the same fresh home
  for (const [args, expected] of [
    [['procedure-tree', '--bogus'], ptProblem('unexpected argument --bogus')],
    [['procedure-tree', 'extra'], ptProblem('unexpected argument extra')],
    [['procedure-tree', '--json=true'], ptProblem('unexpected argument --json=true')],
    [['procedure-tree', '--home'], ptProblem('option --home needs a value')],
    [['procedure-tree', '--home', fresh, '--home', fresh], ptProblem('option --home given more than once')],
  ]) {
    // --home is appended by runIn; for the "--home needs a value" case append makes the last --home point at fresh —
    // instead run that one raw so the --home is truly at the end.
    if (args[args.length - 1] === '--home') refused(runRaw(args), expected);
    else refused(runIn(fresh, args), expected);
  }
  assert.equal(existsSync(join(fresh, 'memory')), false, 'no refused invocation may create the memory directory of the fresh home');
});

test('boundary-op refusals do NOT mutate the store: a mistyped --dry-run / --reasn / duplicate --reason / stray word leaves the boundary at hard; the accepted forms (--input + --reason, --input-file, --json) still apply the operation', (t) => {
  const h = boundaryFixture(t);
  const { home, store, b1, b2 } = h;
  const softPayload = JSON.stringify({ id: b1.id, strength: 'soft' });
  assert.equal(strengthOf(store, b1.id), 'hard');
  // each refusal is exit 2 with the exact problem line + usage, and strength stays hard
  refused(runIn(home, ['boundary-op', 'relax', '--dry-run', '--input', softPayload]), bProblem('unexpected argument --dry-run'));
  refused(runIn(home, ['boundary-op', 'relax', '--input', softPayload, '--reasn', 'override']), bProblem('unexpected argument --reasn'));
  refused(runIn(home, ['boundary-op', 'relax', '--input', '--json']), bProblem('option --input needs a value'));
  refused(runIn(home, ['boundary-op', 'relax', '--input', softPayload, '--reason', 'one', '--reason', 'two']), bProblem('option --reason given more than once'));
  refused(runIn(home, ['boundary-op', 'relax', '--input', softPayload, '--home', home]), bProblem('option --home given more than once'));
  refused(runIn(home, ['boundary-op', 'relax', 'tighten', '--input', softPayload]), bProblem('unexpected argument tighten'));
  refused(runIn(home, ['boundary-op', 'retire', '--input', JSON.stringify({ id: b1.id, reason: 'typo test' }), '--dry-run']), bProblem('unexpected argument --dry-run'));
  assert.equal(strengthOf(store, b1.id), 'hard', 'no refused boundary-op changed the boundary');
  assert.equal(store.get(b1.id).entry.archivedAt ?? null, null, 'no refused retire archived the boundary');

  // accepted form 1: --input '<json>' + --reason override + --json; the operation applies for real
  const real = runIn(home, ['boundary-op', 'relax', '--input', softPayload, '--reason', 'r160 real weaken', '--json']);
  assert.equal(real.status, 0, real.stderr);
  const out = JSON.parse(real.stdout);
  assert.equal(out.op, 'relax');
  assert.equal(out.entry ? out.entry.strength : out.entries[0].strength, 'soft');
  assert.equal(strengthOf(store, b1.id), 'soft');
  assert.ok(Array.isArray(out.entries) ? out.entries.every((e) => typeof e.id === 'string') : typeof out.entry.id === 'string');

  // accepted form 2: --input-file <path> (payload carries its own reason) — applies to the second boundary
  const file = join(home, 'r160-payload.json');
  writeFileSync(file, JSON.stringify({ id: b2.id, strength: 'soft', reason: 'r160 via input-file' }), 'utf8');
  const fromFile = runIn(home, ['boundary-op', 'relax', '--input-file', file, '--json']);
  assert.equal(fromFile.status, 0, fromFile.stderr);
  assert.equal(JSON.parse(fromFile.stdout).op, 'relax');
  assert.equal(strengthOf(store, b2.id), 'soft');

  // a repeated --json switch is harmless (idempotent switch): a real retire still prints one JSON envelope and archives
  const again = runIn(home, ['boundary-op', 'retire', '--input', JSON.stringify({ id: b2.id, reason: 'r160 retire after relax' }), '--json', '--json']);
  assert.equal(again.status, 0, again.stdout.slice(0, 200));
  assert.equal(JSON.parse(again.stdout).op, 'retire');
  assert.notEqual(store.get(b2.id).entry.archivedAt ?? null, null);
  // procedure-tree: accepted forms work on the fixture home (json + repeated switch, and human output)
  const ptJson = runIn(home, ['procedure-tree', '--json', '--json']);
  assert.equal(ptJson.status, 0, ptJson.stderr);
  assert.equal(typeof JSON.parse(ptJson.stdout), 'object');
  const ptHuman = runIn(home, ['procedure-tree']);
  assert.equal(ptHuman.status, 0, ptHuman.stderr);
  assert.equal(ptHuman.stdout.length > 0, true);
});

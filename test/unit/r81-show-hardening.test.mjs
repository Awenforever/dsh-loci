import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 81 (8.6.39) — hardening of `dsh-loci show` after the 8.6.38 review:
 *  - it really opens the store readOnly: true (a missing home is not created; an existing store is byte-for-byte
 *    untouched by reading), and reports a missing database the same way as a missing id;
 *  - only the live field names are printed (attempt/next/outcome/when — pattern/fix/prevents were pre-v15 column
 *    names, renamed by v15 and no longer returned by mapRow; 8.6.38 listed them and they could never print);
 *  - options accept both `--rev N` / `--rev=N` and `--as-of <iso>` / `--as-of=<iso>`; duplicates, unknown options and
 *    a second positional argument are refused with exit 2 instead of being silently ignored;
 *  - `--rev N` for an existing memory names the missing revision instead of the misleading "memory not found".
 */
const repo = join(import.meta.dirname, '..', '..');
const cli = join(repo, 'scripts', 'cli.mjs');
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function run(args) {
  return spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', timeout: 60_000 });
}
function fileMap(root) {
  const files = new Map();
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else files.set(full.slice(root.length), { size: st.size, mtimeMs: st.mtimeMs, sha: createHash('sha256').update(readFileSync(full)).digest('hex') });
    }
  };
  walk(root);
  return files;
}

test('show opens the store read-only: a fresh home is not created and an existing store is untouched', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-show-ro-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  // 1) A home with no database: exit 1, same "memory not found" shape, and nothing was created on disk.
  const freshHome = join(base, 'fresh-home');
  const fresh = run(['show', 'm_no_such_memory', '--home', freshHome]);
  assert.equal(fresh.status, 1, fresh.stderr);
  assert.equal(fresh.stdout, '');
  assert.equal(fresh.stderr.trim(), 'show failed: memory not found: m_no_such_memory');
  assert.equal(existsSync(join(freshHome, 'memory')), false, 'show must not create a memory directory in a fresh home');
  const freshJson = run(['show', 'm_no_such_memory', '--home', freshHome, '--json']);
  assert.equal(freshJson.status, 1);
  assert.deepEqual(JSON.parse(freshJson.stdout), { error: 'memory not found: m_no_such_memory', id: 'm_no_such_memory' });
  assert.equal(existsSync(freshHome) && readdirSync(freshHome).length > 0, false, 'fresh home stays absent/empty');
  // 2) An existing store: every file under the home is identical before and after a full set of show calls.
  const home = join(base, 'home');
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.39' });
  const scopes = resolveScopes({ sessionId: 'r81-ro', cwd: home });
  const entry = store.write({ scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a read-only test' }, status: 'active', class: 'episode', title: 'Read only probe', body: 'Read only body' }).entry;
  store.close();
  const before = fileMap(home);
  assert.ok([...before.keys()].some((f) => f.endsWith('memory.db')), 'the seeded database exists');
  assert.ok([...before.keys()].some((f) => f.endsWith('audit.jsonl')), 'the seeded audit log exists');
  for (const args of [['show', entry.id], ['show', entry.id, '--json'], ['show', entry.id, '--rev', '1'], ['show', entry.id, '--as-of', '2026-12-22T00:00:00Z'], ['show', entry.id, '--rev', '99']]) {
    const r = run([...args, '--home', home]);
    assert.ok(r.status === 0 || r.status === 1, `${args.join(' ')}: ${r.stderr}`);
  }
  const after = fileMap(home);
  for (const [file, info] of before) {
    assert.ok(after.has(file), `${file} disappeared`);
    assert.deepEqual(after.get(file), info, `${file} changed while show was only reading`);
  }
  // Reading a WAL-mode SQLite database read-only can leave SQLite's own empty -wal / -shm sidecars behind. They are
  // engine bookkeeping, not writes by show: the database and audit files above are byte-for-byte identical (and
  // their mtimes are unchanged). Any other new file would be a real write and fails here.
  for (const [file, info] of after) {
    if (before.has(file)) continue;
    assert.match(file, /memory\.db-(wal|shm)$/, `unexpected new file written by show: ${file}`);
    if (file.endsWith('-wal')) assert.equal(info.size, 0, 'the WAL sidecar left by a read-only open stays empty');
  }
});

test('show prints the live episode fields and JSON-escaped boundary exceptions, and no pre-v15 dead names', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-show-fields-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.39' });
  const scopes = resolveScopes({ sessionId: 'r81-fields', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a fields test' }, status: 'active' };
  const ep = store.write({ ...fields, class: 'episode', title: 'Lesson fields', body: 'Lesson body.', attempt: 'tried alpha', next: 'try beta', outcome: 'gamma happened', whenCondition: 'when edge occurs' }).entry;
  const b = store.write({ ...fields, class: 'boundary', title: 'Quoted rule', body: 'Boundary body.', whenCondition: 'must stay quoted', strength: 'hard', exceptions: ['initial'] }).entry;
  const hostile = ['quote " and \\ backslash', 'multi\nline exception', 'tab\there'];
  store.db.prepare('UPDATE memory SET exceptions = ? WHERE id = ?').run(JSON.stringify(hostile), b.id);
  // Give the boundary a provenance path through a real node row so the `from:` line and `pathLabels` are exercised.
  const nodeId = 'workspace:r81-fields';
  store.db.prepare('INSERT INTO node (id, kind, parent_id, label, aliases, created_at, last_seen) VALUES (?, ?, NULL, ?, ?, ?, ?)').run(nodeId, 'workspace', 'r81 workspace', '[]', 1_700_000_000_000, 1_700_000_000_000);
  store.db.prepare('UPDATE memory SET path = ? WHERE id = ?').run(nodeId, b.id);
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const showEp = run(['show', ep.id, '--home', home]);
  assert.equal(showEp.status, 0, showEp.stderr);
  for (const line of ['attempt: tried alpha', 'next: try beta', 'outcome: gamma happened', 'when: when edge occurs']) assert.ok(showEp.stdout.includes(line + '\n'), `missing "${line}" in:\n${showEp.stdout}`);
  // 8.6.38 listed three pre-v15 names (pattern/fix/prevents) that mapRow no longer returns (v15 renamed them to
  // attempt/next/outcome); 8.6.39 removed those dead lines. No such lines may appear now.
  for (const dead of ['\npattern:', '\nfix:', '\nprevents:']) assert.equal(showEp.stdout.includes(dead), false, `pre-v15 name leaked: ${dead}`);
  const epJson = JSON.parse(run(['show', ep.id, '--home', home, '--json']).stdout);
  assert.equal(epJson.entry.attempt, 'tried alpha');
  assert.equal(epJson.entry.next, 'try beta');
  assert.equal(epJson.entry.outcome, 'gamma happened');
  assert.equal(epJson.entry.whenCondition, 'when edge occurs');
  for (const deadKey of ['pattern', 'fix', 'prevents']) assert.equal(deadKey in epJson.entry, false, `entry.${deadKey} must not be exposed`);

  const showB = run(['show', b.id, '--home', home]);
  assert.equal(showB.status, 0, showB.stderr);
  assert.ok(showB.stdout.includes('when: must stay quoted\n'));
  assert.ok(showB.stdout.includes('strength: hard\n'));
  assert.ok(showB.stdout.includes('from: r81 workspace [workspace]\n'), 'a provenance path prints its node label and kind');
  for (const item of hostile) assert.ok(showB.stdout.includes('exception: ' + JSON.stringify(item) + '\n'), `exception line for ${JSON.stringify(item)} missing:\n${showB.stdout}`);
  assert.equal(showB.stdout.includes('exception: "multi\nline exception"'), false, 'a newline inside an exception must stay escaped on one line');
  const bJson = JSON.parse(run(['show', b.id, '--home', home, '--json']).stdout);
  assert.deepEqual(bJson.entry.exceptions, hostile);
  assert.deepEqual(bJson.entry.pathLabels, [{ id: nodeId, kind: 'workspace', label: 'r81 workspace' }]);
  assert.equal(showEp.stdout.includes('from:'), false, 'an entry with no provenance path prints no from: line');
});

test('show option forms: --rev=N and --as-of=<iso> work; duplicates, unknown options, extra ids and a missing revision are reported', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-show-options-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.39' });
  const scopes = resolveScopes({ sessionId: 'r81-options', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in an options test' }, status: 'active' };
  const ep = store.write({ ...fields, class: 'episode', title: 'Options probe', body: 'Options original body' }).entry;
  await sleep(50);
  const tMid = Date.now();
  await sleep(50);
  store.update(ep.id, { title: 'Options probe', body: 'Options updated body', change: 'wording' });
  const other = store.write({ ...fields, class: 'episode', title: 'Other probe', body: 'Other body' }).entry;
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const at = (args) => run([...args, '--home', home]);
  const midIso = new Date(tMid).toISOString();

  // Equals forms.
  const eqRev = at(['show', ep.id, '--rev=1']);
  assert.equal(eqRev.status, 0, eqRev.stderr);
  assert.ok(eqRev.stdout.startsWith(`${ep.id}@1 · episode · superseded`), eqRev.stdout);
  assert.ok(eqRev.stdout.includes('Options original body'));
  const eqRevJson = run(['--json', 'show', ep.id, `--rev=2`, '--home', home]);
  assert.equal(eqRevJson.status, 0, eqRevJson.stderr);
  assert.equal(JSON.parse(eqRevJson.stdout).entry.revision, 2);
  const eqAsOf = at(['show', ep.id, `--as-of=${midIso}`]);
  assert.equal(eqAsOf.status, 0, eqAsOf.stderr);
  assert.ok(eqAsOf.stdout.startsWith(`${ep.id}@1 · episode · superseded later · workspace:`), eqAsOf.stdout);
  assert.ok(eqAsOf.stdout.includes(`as of ${midIso}`));
  assert.ok(eqAsOf.stdout.includes('Options original body'));
  // Space and equals forms mixed are still one option; repeats in either form are refused.
  const mixedDup = at(['show', ep.id, '--rev', '1', '--rev=2']);
  assert.equal(mixedDup.status, 2);
  assert.equal(mixedDup.stderr.trim(), '--rev given more than once');
  const dupAsOf = at(['show', ep.id, '--as-of', midIso, `--as-of=${midIso}`]);
  assert.equal(dupAsOf.status, 2);
  assert.equal(dupAsOf.stderr.trim(), '--as-of given more than once');
  const dupSame = at(['show', ep.id, '--rev', '1', '--rev', '1']);
  assert.equal(dupSame.status, 2);
  assert.equal(dupSame.stderr.trim(), '--rev given more than once');
  const eqBad = at(['show', ep.id, '--rev=abc']);
  assert.equal(eqBad.status, 2);
  assert.equal(eqBad.stderr.trim(), '--rev must be a positive integer');
  const asOfEmpty = at(['show', ep.id, '--as-of=']);
  assert.equal(asOfEmpty.status, 2);
  assert.equal(asOfEmpty.stderr.trim(), '--as-of must be an ISO 8601 date or timestamp');

  // Extra positional arguments and unknown options are refused, not ignored.
  const extra = at(['show', ep.id, other.id]);
  assert.equal(extra.status, 2);
  assert.equal(extra.stdout, '');
  assert.ok(extra.stderr.startsWith(`unexpected argument: ${other.id} (show takes exactly one id)\n`), extra.stderr);
  assert.ok(extra.stderr.includes('usage: dsh-loci show <id>'));
  const bogus = at(['show', ep.id, '--bogus']);
  assert.equal(bogus.status, 2);
  assert.equal(bogus.stdout, '');
  assert.ok(bogus.stderr.startsWith('unknown option for show: --bogus\n'), bogus.stderr);
  assert.ok(bogus.stderr.includes('usage: dsh-loci show <id>'));
  const bogusBefore = run(['--bogus', 'show', ep.id, '--home', home]);
  assert.equal(bogusBefore.status, 2);
  assert.ok(bogusBefore.stderr.startsWith('unknown option for show: --bogus\n'), bogusBefore.stderr);

  // Missing revision of an existing memory is named as such; a missing memory keeps its own message.
  const noRev = at(['show', ep.id, '--rev', '99']);
  assert.equal(noRev.status, 1);
  assert.equal(noRev.stdout, '');
  assert.equal(noRev.stderr.trim(), `show failed: ${ep.id} has no revision 99`);
  const noRevJson = run(['show', ep.id, '--rev=99', '--json', '--home', home]);
  assert.equal(noRevJson.status, 1);
  assert.deepEqual(JSON.parse(noRevJson.stdout), { error: `${ep.id} has no revision 99`, id: ep.id });
  const noMemRev = at(['show', 'm_no_such_memory', '--rev', '1']);
  assert.equal(noMemRev.status, 1);
  assert.equal(noMemRev.stderr.trim(), 'show failed: memory not found: m_no_such_memory');
  const noMemAsOf = at(['show', 'm_no_such_memory', '--as-of', midIso]);
  assert.equal(noMemAsOf.status, 1);
  assert.equal(noMemAsOf.stderr.trim(), 'show failed: memory not found: m_no_such_memory');
});

test('show human output escapes evidence, renders non-string steps as JSON and normalizes carriage returns in the body', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-show-fidelity-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.39' });
  const scopes = resolveScopes({ sessionId: 'r81-fidelity', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', status: 'active' };
  const quote = 'quote "with" \n newline and backslash \\ done';
  const body = 'line one\r\nline two\rline three';
  const proc = store.write({ ...fields, class: 'procedure', title: 'Hostile fields', body, evidence: { quote }, goal: 'render safely', whenCondition: 'when hostile fields arrive', outcomeKey: 'rendered', steps: ['ok', 42, null, { a: 1 }, 'line\nbreak'], verifyCmd: 'echo never-run' }).entry;
  // Store.write normalizes CR/CRLF in body to LF on the normal write path; a direct SQL update simulates an imported
  // or legacy row that still holds raw carriage returns (and direct rows can also hold non-string steps), so the
  // renderer is exercised on what a stored row may actually contain.
  store.db.prepare('UPDATE memory SET body = ? WHERE id = ?').run(body, proc.id);
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const human = run(['show', proc.id, '--home', home]);
  assert.equal(human.status, 0, human.stderr);
  // Evidence is JSON-quoted on one line: inner quotes, backslashes and newlines are escaped, not printed raw.
  assert.ok(human.stdout.includes(`evidence: ${JSON.stringify(quote)}\n`), `evidence must be JSON-escaped:\n${human.stdout}`);
  assert.equal(human.stdout.includes('evidence: "quote "with"'), false, 'raw inner quotes must not break the evidence line');
  // Non-string steps are rendered as JSON, never through JavaScript coercion. 8.6.167: metadata labels are single
  // lines — a newline inside a stored step is folded to a space (r81 printed `step 5: line\nbreak` raw, which let a
  // stored value forge extra show lines); the stored value itself is unchanged (`--json` below still has the newline).
  for (const line of ['step 1: ok', 'step 2: 42', 'step 3: null', 'step 4: {"a":1}', 'step 5: line break']) assert.ok(human.stdout.includes(line), `missing ${JSON.stringify(line)} in:\n${human.stdout}`);
  assert.equal(human.stdout.includes('step 5: line\nbreak'), false, 'a newline in a step no longer splits the labelled line');
  assert.equal(human.stdout.includes('[object Object]'), false);
  // Body carriage returns are shown as line feeds in the human view (JSON stays byte-exact).
  assert.equal(human.stdout.includes('\r'), false, 'human output carries no raw carriage return');
  assert.ok(human.stdout.includes('line one\nline two\nline three'), 'CRLF and CR both display as line feeds');
  const asJson = JSON.parse(run(['show', proc.id, '--home', home, '--json']).stdout);
  assert.equal(asJson.entry.body, body, '--json keeps the stored body unchanged');
  assert.equal(asJson.entry.evidence.quote, quote);
  assert.deepEqual(asJson.entry.steps, ['ok', 42, null, { a: 1 }, 'line\nbreak']);
});

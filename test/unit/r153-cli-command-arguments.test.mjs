import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 153 (8.6.106) — CLI argument hygiene for the simple commands `stats` / `doctor` / `review` / `export` /
 * `maintenance`, the CLI counterpart of the 8.6.103 slash guard. Each accepts only its listed options
 * (`--json`, `--home <dir>`; `--all` for review; `--session` and `--scope <kind>` for stats) and refuses any other
 * word BEFORE opening the store or doing any work:
 *   <command>: unexpected argument <token>
 *   usage: dsh-loci <command> ...
 * with exit code 2, the message on stderr and nothing on stdout. A value option with no value (at the end or followed
 * by another `--flag`) is refused too: `<command>: option --<name> needs a value` + the same usage line.
 * `--flag=value`, single-dash options and positional words are all unexpected arguments. `--version` / `-v` remain
 * the global CLI version (handled before the command switch).
 */
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const version = JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version;
const run = (args, cwd) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args], { encoding: 'utf8', cwd });
const USAGE = {
  stats: 'usage: dsh-loci stats [--json] [--session] [--scope <kind>] [--home <dir>]',
  doctor: 'usage: dsh-loci doctor [--json] [--home <dir>]',
  review: 'usage: dsh-loci review [--all] [--json] [--home <dir>]',
  export: 'usage: dsh-loci export [--json] [--home <dir>]',
  maintenance: 'usage: dsh-loci maintenance [--json] [--home <dir>]',
};

function refusedBy(t, args, command, message) {
  const r = run(args);
  assert.equal(r.status, 2, `${args.join(' ')} → exit 2 (got ${r.status}; stderr ${r.stderr})`);
  assert.equal(r.stdout, '', `${args.join(' ')} → nothing on stdout`);
  assert.equal(r.stderr, `${command}: ${message}\n${USAGE[command]}\n`, `${args.join(' ')} → stderr`);
}

test('CLI stats / doctor / review / export / maintenance refuse unexpected arguments before opening the store (fresh home stays untouched)', (t) => {
  const fresh = mkdtempSync(join(tmpdir(), 'loci-r153-fresh-'));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  const home = ['--home', fresh];
  refusedBy(t, ['stats', '--bogus', ...home], 'stats', 'unexpected argument --bogus');
  refusedBy(t, ['stats', 'extra', ...home], 'stats', 'unexpected argument extra');
  refusedBy(t, ['doctor', '--fix', ...home], 'doctor', 'unexpected argument --fix');
  refusedBy(t, ['doctor', 'x', ...home], 'doctor', 'unexpected argument x');
  refusedBy(t, ['review', '--json=1', ...home], 'review', 'unexpected argument --json=1');
  refusedBy(t, ['review', 'x', ...home], 'review', 'unexpected argument x');
  refusedBy(t, ['review', '--limit', '3', ...home], 'review', 'unexpected argument --limit');
  refusedBy(t, ['export', '--bogus', ...home], 'export', 'unexpected argument --bogus');
  refusedBy(t, ['export', '--out', 'x', ...home], 'export', 'unexpected argument --out');
  refusedBy(t, ['maintenance', '--dry-run', ...home], 'maintenance', 'unexpected argument --dry-run');
  refusedBy(t, ['maintenance', '--bogus', ...home], 'maintenance', 'unexpected argument --bogus');
  // refusals came before ensureMemoryRoot(new Store()): the fresh home was never given a memory directory
  assert.equal(existsSync(join(fresh, 'memory')), false, 'a refused command must not create the memory directory');
  // the global --version / -v shortcut still answers for the whole CLI (unchanged, handled before the command switch)
  assert.equal(run(['doctor', '--version']).status, 0);
  assert.equal(run(['doctor', '--version']).stdout.trim(), version);
  assert.equal(existsSync(join(fresh, 'memory')), false);
});

test('CLI value options need a value and only the exact long forms are accepted (--flag=value, single-dash and stray words are refused)', (t) => {
  const fresh = mkdtempSync(join(tmpdir(), 'loci-r153-forms-'));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  const home = ['--home', fresh];
  // missing values: at the end, or followed by another --flag (flag() would have read that as an empty value)
  refusedBy(t, ['doctor', '--home'], 'doctor', 'option --home needs a value');
  refusedBy(t, ['stats', '--scope'], 'stats', 'option --scope needs a value');
  refusedBy(t, ['stats', '--scope', '--home', fresh], 'stats', 'option --scope needs a value');
  refusedBy(t, ['stats', '--home'], 'stats', 'option --home needs a value');
  refusedBy(t, ['stats', '--home', '--json'], 'stats', 'option --home needs a value');
  refusedBy(t, ['review', '--all', '--home'], 'review', 'option --home needs a value');
  refusedBy(t, ['export', '--home', '--json'], 'export', 'option --home needs a value');
  refusedBy(t, ['maintenance', '--home'], 'maintenance', 'option --home needs a value');
  // only exact long forms: --flag=value is one unknown token; single-dash options are unknown; extra positional words are unknown
  refusedBy(t, ['stats', '--home=tmp'], 'stats', 'unexpected argument --home=tmp');
  refusedBy(t, ['stats', '--json=true', ...home], 'stats', 'unexpected argument --json=true');
  refusedBy(t, ['export', '-h', ...home], 'export', 'unexpected argument -h');
  refusedBy(t, ['maintenance', '-j', ...home], 'maintenance', 'unexpected argument -j');
  refusedBy(t, ['review', '--all=x', ...home], 'review', 'unexpected argument --all=x');
  refusedBy(t, ['doctor', '--verbose', ...home], 'doctor', 'unexpected argument --verbose');
  assert.equal(existsSync(join(fresh, 'memory')), false, 'no refused form may create the memory directory');
});

test('CLI accepted forms still work: --json and --home anywhere, --session / --scope for stats, --all for review; real export writes once and a refused export writes nothing', (t) => {
  const opened = openTestStore(t);
  const home = opened.home;
  const at = ['--home', home];
  const markdownCount = () => (existsSync(opened.paths.markdown)
    ? readdirSync(opened.paths.markdown, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).length
    : 0);
  const fields = { scope: 'workspace', scopeKey: opened.scopes.workspace, scopeLabel: opened.scopes.labels.workspace, trustSource: 'tool', status: 'active', evidence: { quote: 'r153 q' } };
  opened.store.write({ ...fields, class: 'episode', title: 'cli hygiene note', body: 'rollout r153marker hygiene.' });
  const archived = opened.store.write({ ...fields, class: 'episode', title: 'cli archived note', body: 'archived r153marker.' }).entry;
  opened.store.archive(archived.id, true);
  assert.equal(markdownCount(), 0, 'fixture starts with no markdown files');

  // export: refused before anything (0 files), a real export writes its files, a second refused export writes nothing more
  refusedBy(t, ['export', '--bogus', ...at], 'export', 'unexpected argument --bogus');
  assert.equal(markdownCount(), 0, 'refused export wrote no files');
  const exported = run(['export', ...at, '--json'], home);
  assert.equal(exported.status, 0, exported.stderr);
  const exportJson = JSON.parse(exported.stdout);
  assert.ok(exportJson.files > 0 && exportJson.bytes > 0 && typeof exportJson.exportFile === 'string', exported.stdout);
  assert.equal(markdownCount(), exportJson.files, 'the real export wrote exactly its reported number of markdown files');
  refusedBy(t, ['export', '--bogus', ...at], 'export', 'unexpected argument --bogus');
  assert.equal(markdownCount(), exportJson.files, 'a refused export after a real one leaves the files unchanged');

  // maintenance: refused runs nothing (no stdout), the real forms still emit JSON or the human line
  refusedBy(t, ['maintenance', '--dry-run', ...at], 'maintenance', 'unexpected argument --dry-run');
  const maint = run(['maintenance', '--json', ...at], home);
  assert.equal(maint.status, 0, maint.stderr);
  const maintJson = JSON.parse(maint.stdout);
  assert.ok('expiredWorking' in maintJson && 'closedCandidates' in maintJson && 'reindexed' in maintJson && 'optimized' in maintJson, maint.stdout);
  const maintHuman = run(['maintenance', ...at], home);
  assert.equal(maintHuman.status, 0, maintHuman.stderr);
  assert.ok(maintHuman.stdout.startsWith('maintenance {'), maintHuman.stdout);

  // stats: --json, --session, --scope <kind>, and flags ordered before the command
  const stats1 = run(['stats', '--json', ...at], home);
  assert.equal(stats1.status, 0, stats1.stderr);
  const statsJson = JSON.parse(stats1.stdout);
  assert.equal(statsJson.schemaVersion, 23);
  assert.ok(statsJson.revisions >= 2 && statsJson.heads >= 2, stats1.stdout.slice(0, 160));
  const statsBefore = run(['--json', 'stats', ...at], home);
  assert.equal(statsBefore.status, 0, statsBefore.stderr);
  assert.equal(JSON.parse(statsBefore.stdout).heads, statsJson.heads, 'flag order does not change the answer');
  for (const extra of [['--session'], ['--scope', 'workspace']]) {
    const s = run(['stats', ...extra, ...at], home);
    assert.equal(s.status, 0, `stats ${extra.join(' ')}: ${s.stderr}`);
    assert.ok(s.stdout.includes('schema      v23'), s.stdout.slice(0, 120));
  }
  const statsScoped = run(['stats', '--scope', 'workspace', '--json', ...at], home);
  assert.equal(statsScoped.status, 0, statsScoped.stderr);
  assert.equal(JSON.parse(statsScoped.stdout).schemaVersion, 23);

  // doctor: --json and --home anywhere still produce the diagnostic report
  const doc = run(['doctor', '--json', ...at], home);
  assert.equal(doc.status, 0, doc.stderr);
  const docJson = JSON.parse(doc.stdout);
  assert.ok(typeof docJson.status === 'string' && Array.isArray(docJson.checks) && docJson.checks.length > 0, doc.stdout.slice(0, 160));
  const docBefore = run(['--json', 'doctor', ...at], home);
  assert.equal(docBefore.status, 0, docBefore.stderr);
  assert.equal(JSON.parse(docBefore.stdout).status, docJson.status);

  // review: scoped and --all, JSON and human, repeated --all idempotent, flags before the command
  const revJson = run(['review', '--json', ...at], home);
  assert.equal(revJson.status, 0, revJson.stderr);
  const rev = JSON.parse(revJson.stdout);
  assert.equal(rev.withheld.total, 0);
  assert.equal(rev.archived.total, 1, 'scoped review (cwd = home) lists the archived entry of this workspace');
  assert.equal(rev.archived.entries[0].id, archived.id);
  const revAll = run(['review', '--all', '--json', ...at], home);
  assert.equal(revAll.status, 0, revAll.stderr);
  const revAllJson = JSON.parse(revAll.stdout);
  assert.equal(revAllJson.archived.total, 1);
  assert.equal(revAllJson.archived.entries[0].id, archived.id);
  const revAllHuman = run(['review', '--all', ...at], home);
  assert.equal(revAllHuman.status, 0, revAllHuman.stderr);
  assert.ok(revAllHuman.stdout.includes(`archived  ${archived.id} · episode · cli archived note`), revAllHuman.stdout);
  const revTwice = run(['review', '--all', '--all', ...at], home);
  assert.equal(revTwice.status, 0, revTwice.stderr);
  assert.equal(revTwice.stdout, revAllHuman.stdout, 'repeating --all is idempotent');
  const revBefore = run(['--json', 'review', ...at], home);
  assert.equal(revBefore.status, 0, revBefore.stderr);
  assert.equal(JSON.parse(revBefore.stdout).archived.total, 1);
});

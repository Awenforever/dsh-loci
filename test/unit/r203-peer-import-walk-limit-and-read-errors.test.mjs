import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { importPeer, readAutoMemory, readClaudeMemory } from '../../src/host/store/importers.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 202 (8.6.152) — the peer importers' bounded Markdown walker reports what it left unexamined, and the
 * auto-memory bridge reports per-file problems instead of aborting. Follows 8.6.146 (Loci import walker reports
 * truncation) and 8.6.147 (Claude links confined and unreadable topic files reported); the peer walkers in
 * importers.js were still silent at MAX_FILES and auto-memory's readFileSync was uncaught.
 *
 * Observed on the 8.6.151 source (probe-peer-import-limit-r203.mjs, throwaway mkdtemp dirs, lines 6, cleanup removed,
 * same invocations before/after): a fixture of 5001 Markdown files under many/_user:
 *  - before — `readAutoMemory(many, {errors: []})` → read=5000, errors=0 (5001st file never examined, nothing said);
 *    `readClaudeMemory(many/_user, {errors: []})` → read=5000, errors=0. Small 2-file fixtures → read=2 errors=0 both.
 *  - after — both readers → read=5000, errors=1, firstError `{file: "<home>\\many\\_user", error: "file limit reached
 *    (5000); remaining Markdown files were not scanned"}`; small fixtures still read=2 errors=0.
 * Also observed in code (not OS-reproducible without ACLs in this suite): auto-memory's readFileSync had no try/catch
 * (one unreadable topic file aborted the whole batch with a raw throw, unlike the Claude bridge), the top-level
 * readdirSync was uncaught, unreadable subdirectories vanished in walkMarkdown's bare catch, and each auto-memory
 * folder was walked independently so the entries cap could creep past MAX_FILES across folders.
 *
 * Change (src/host/store/importers.js only):
 *  - walkMarkdown(dir, out, options): optional report(file,message) + shared state; reports unreadable directories and
 *    one truncation notice per walk (state.truncated) when entries remain past the limit; out may be shared across
 *    sibling folders; limit is options.limit ?? MAX_FILES. Bound unchanged (5000).
 *  - readAutoMemory(dir, options): accepts options.errors ([{file,error}]) and options.maxFiles (non-negative int,
 *    default 5000); walks ALL folders into one shared budget; wraps top-level readdirSync and per-file readFileSync
 *    (report relative path + message, keep importing the others). Disabled/superseded/empty entries are skipped as before.
 *  - readClaudeMemory(dir, options): accepts options.maxFiles; passes report/state to walkMarkdown; a failed read of
 *    MEMORY.md is reported as `MEMORY.md` and the on-disk topic files are still read. Link/dangling/unreadable-topic
 *    reporting from 8.6.147 unchanged.
 *  - importPeer: creates errors before reading and passes it to BOTH readers (auto-memory call was missing it); the
 *    existing `errors` field of `{from, read, imported, skipped, errors}` carries the reports on dry runs and normal runs.
 * Tests use the small maxFiles option to exercise the bound without creating 5001 files; the 5000 default is covered by
 * the probe above. The unreadable-file/unreadable-directory branches are reviewed by code inspection only here (creating
 * a reliably unreadable file/dir needs OS ACLs; not attempted on Windows), and recorded as such in the docs.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function autoFile(dir, folder, name, title) {
  mkdirSync(join(dir, folder), { recursive: true });
  writeFileSync(join(dir, folder, `${name}.md`), `---\nname: ${name}\ntitle: ${title}\ndescription: d\ntype: feedback\n---\n\nbody of ${title}\n`, 'utf8');
}

function claudeFile(dir, name, title) {
  writeFileSync(join(dir, `${name}.md`), `# ${title}\n\nbody of ${title}\n`, 'utf8');
}

test('readAutoMemory: one global budget across folders, default reports nothing on small input, truncation reported once per walk', (t) => {
  const base = mkdtempSync(join(tmpdir(), 'loci-r203-am-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  autoFile(base, '--p1--', 'alpha', 'Alpha');
  autoFile(base, '--p2--', 'beta', 'Beta');
  autoFile(base, '--p2--', 'gamma', 'Gamma');

  // control: under the bound nothing is reported
  const okErrors = [];
  const all = readAutoMemory(base, { errors: okErrors });
  assert.deepEqual(all.map((e) => e.title).sort(), ['Alpha', 'Beta', 'Gamma']);
  assert.deepEqual(okErrors, []);

  // maxFiles: 1 → exactly one entry despite files living in two folders; one truncation report names the first skipped folder
  const errors1 = [];
  const one = readAutoMemory(base, { errors: errors1, maxFiles: 1 });
  assert.equal(one.length, 1);
  assert.equal(errors1.length, 1);
  assert.match(errors1[0].error, /^file limit reached \(1\); remaining Markdown files were not scanned$/);
  assert.ok(errors1[0].file.startsWith(base), 'the report points at the directory where files were left unexamined');

  // maxFiles: 0 → zero entries, exactly one report (nested/sibling folders do not repeat it)
  const errors0 = [];
  const zero = readAutoMemory(base, { errors: errors0, maxFiles: 0 });
  assert.equal(zero.length, 0);
  assert.equal(errors0.length, 1);
  assert.match(errors0[0].error, /^file limit reached \(0\)/);

  // maxFiles: 2 → two entries across the folders and one truncation report; requesting 3 reads all three with no report
  const errors2 = [];
  assert.equal(readAutoMemory(base, { errors: errors2, maxFiles: 2 }).length, 2);
  assert.equal(errors2.length, 1);
  const errors3 = [];
  assert.equal(readAutoMemory(base, { errors: errors3, maxFiles: 3 }).length, 3);
  assert.equal(errors3.length, 0);

  // without an errors array the reader behaves like before (no throw, entries still returned)
  assert.equal(readAutoMemory(base, { maxFiles: 2 }).length, 2);
});

test('readClaudeMemory: truncation report at maxFiles, no false reports below it, MEMORY.md index still works', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loci-r203-claude-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, 'MEMORY.md'), '- [Alpha](alpha.md) — hook\n- [Beta](beta.md)\n', 'utf8');
  claudeFile(dir, 'alpha', 'Alpha');
  claudeFile(dir, 'beta', 'Beta');
  claudeFile(dir, 'gamma', 'Gamma');
  claudeFile(dir, 'delta', 'Delta');

  const okErrors = [];
  const all = readClaudeMemory(dir, { errors: okErrors });
  assert.deepEqual(all.map((e) => e.title).sort(), ['Alpha', 'Beta', 'Delta', 'Gamma']);
  assert.deepEqual(okErrors, []);

  const errors2 = [];
  const two = readClaudeMemory(dir, { errors: errors2, maxFiles: 2 });
  assert.equal(two.length, 2);
  assert.equal(errors2.length, 1);
  assert.equal(errors2[0].file, dir);
  assert.match(errors2[0].error, /^file limit reached \(2\); remaining Markdown files were not scanned$/);

  const errors0 = [];
  // maxFiles bounds the on-disk directory walk; the two MEMORY.md index links are still resolved (they are listed
  // explicitly by the user's index, not discovered by the walker), and the unexamined walk still reports once.
  assert.equal(readClaudeMemory(dir, { errors: errors0, maxFiles: 0 }).length, 2);
  assert.equal(errors0.length, 1);
});

test('importPeer passes the errors array to the auto-memory reader on dry run and normal run; CLI shows a clean import with errors []', (t) => {
  const peer = mkdtempSync(join(tmpdir(), 'loci-r203-peer-'));
  t.after(() => rmSync(peer, { recursive: true, force: true }));
  autoFile(peer, '_user', 'one', 'One');
  autoFile(peer, '--proj--', 'two', 'Two');

  const { store } = openTestStore(t);
  const dry = importPeer(store, { from: 'auto-memory', dir: peer, maxFiles: 1, dryRun: true });
  assert.equal(dry.from, 'auto-memory');
  assert.equal(dry.read, 1);
  assert.equal(dry.imported, 0);
  assert.equal(dry.skipped, 1);
  assert.equal(dry.errors.length, 1);
  assert.match(dry.errors[0].error, /^file limit reached \(1\)/);

  const live = importPeer(store, { from: 'auto-memory', dir: peer, maxFiles: 1 });
  assert.equal(live.read, 1);
  assert.equal(live.imported, 1);
  assert.equal(live.errors.length, 1, 'truncation is reported alongside a successful partial import');
  assert.match(live.errors[0].error, /^file limit reached \(1\)/);

  // ordinary CLI auto-memory import: no false errors on a normal complete folder
  const home = mkdtempSync(join(tmpdir(), 'loci-r203-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const clean = mkdtempSync(join(tmpdir(), 'loci-r203-clean-'));
  t.after(() => rmSync(clean, { recursive: true, force: true }));
  autoFile(clean, '_user', 'solo', 'Solo');
  const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, 'import', '--from', 'auto-memory', '--dir', clean, '--json', '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr ?? '');
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.from, 'auto-memory');
  assert.equal(parsed.read, 1);
  assert.equal(parsed.imported, 1);
  assert.deepEqual(parsed.errors, []);
});

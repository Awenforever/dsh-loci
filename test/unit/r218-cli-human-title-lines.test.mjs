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
 * Round 217 (8.6.168) — every human-readable CLI line that prints a stored entry TITLE (and the boundary-op boundary
 * view's title/constraint/exceptions labels) stays on one safe printable line. A stored title passes cleanText at
 * write time, which turns C0/C1 controls into spaces but keeps newlines and tabs; before, the CLI printed it raw.
 *
 * Observed on the 8.6.167 source with probe-cli-titles-r218.mjs (throwaway Harness home, real Store.write, real CLI
 * subprocesses, probe exit 0, stderr 0 bytes, cleanup removed, leftovers 0):
 *   show      title "Deploy\nFAKE title": stdout_len 464, 16 lines, injected whole line "FAKE title".
 *   search    (--all) 3 hits with newline titles: stdout_len 327, 11 lines, injected "FAKE title",
 *             "FAKE action title", "FAKE rule title".
 *   review    (--all) archived entry: stdout_len 257, 6 lines, injected "FAKE archived title".
 *   journal   (--days=1): stdout_len 961, 33 lines, six injected title lines.
 *   archive / restore confirmation: stdout_len 126 / 117, injected "FAKE action title".
 *   boundary-op relax: stdout_len 399, 9 lines, injected "FAKE rule title" and "FAKE constraint".
 *   tab title "Tabbed\ttitle and  two spaces": shown raw with the tab and the double space.
 * Fix (scripts/cli.mjs human paths only): titleLine = outlineFragment (same primitive as the 8.6.165 outline, the
 * 8.6.166 branch lines and the 8.6.167 show metadata labels) folds the stored title: ANSI CSI removed, cleanText
 * controls -> spaces and bidi/zero-width dropped, whitespace folded to single spaces, trimmed. After, every command
 * above has injected_count 0 and the same line counts as healthy output; `--json` still returns the raw stored title.
 */
const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repo, 'scripts', 'cli.mjs');
const run = (args, home) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { encoding: 'utf8', timeout: 60_000 });
const lines = (r) => String(r.stdout).split(/\r?\n/);
const INJECTED = ['FAKE title', 'FAKE archived title', 'FAKE action title', 'FAKE rule title', 'FAKE constraint'];
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-clititle-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.168' });
  const scopes = resolveScopes({ sessionId: 'r218-cli-title-test', cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active' };
  const write = (input) => store.write({ ...fields, ...input }).entry;
  const ep1 = write({ class: 'episode', title: 'Deploy\nFAKE title', body: 'Episode one body.' });
  const ep2 = write({ class: 'episode', title: 'Tabbed\ttitle and  two spaces', body: 'Episode two body.' });
  const arc1 = write({ class: 'episode', title: 'Old\nFAKE archived title', body: 'Archived body.' });
  store.archive(arc1.id, true, { actor: 'tool', reason: 'test archive' });
  const arc2 = write({ class: 'episode', title: 'Archive\nFAKE action title', body: 'Archive action body.' });
  const rule = write({ class: 'boundary', title: 'Rule\nFAKE rule title', body: 'Boundary body.', whenCondition: 'never deploy\nFAKE constraint', strength: 'hard', exceptions: [] });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, ep1, ep2, arc1, arc2, rule };
}

test('CLI show prints title labels on one line; --json keeps the raw stored title', (t) => {
  const { home, ep1, ep2 } = fixture(t);
  const r1 = run(['show', ep1.id], home);
  assert.equal(r1.status, 0, r1.stderr);
  assert.equal(String(r1.stderr).length, 0);
  const l1 = lines(r1);
  assert.equal(l1.includes('FAKE title'), false, 'no injected title line');
  assert.equal(l1.includes('title: Deploy FAKE title'), true);
  assert.equal(l1.some((line) => line.startsWith('FAKE ')), false);
  const r2 = run(['show', ep2.id], home);
  assert.equal(r2.status, 0, r2.stderr);
  const l2 = lines(r2);
  assert.equal(l2.includes('title: Tabbed title and two spaces'), true, 'tab and double space folded');
  assert.equal(l2.some((line) => line.includes('\t')), false, 'no raw tab in the human view');
  const j1 = JSON.parse(String(run(['show', ep1.id, '--json'], home).stdout));
  const j2 = JSON.parse(String(run(['show', ep2.id, '--json'], home).stdout));
  assert.equal(j1.entry.title, 'Deploy\nFAKE title');
  assert.equal(j2.entry.title, 'Tabbed\ttitle and  two spaces');
  assert.equal(l1.length, l1.filter((line) => line.trim() !== '').length + l1.filter((line) => line === '').length, 'sanity');
});

test('search, review and journal list stored titles on one line each', (t) => {
  const { home, ep1, arc1 } = fixture(t);
  const s = run(['search', 'FAKE', '--all'], home);
  assert.equal(s.status, 0, s.stderr);
  const sl = lines(s);
  for (const label of INJECTED) assert.equal(sl.includes(label), false, `search has no injected line ${label}`);
  assert.equal(sl.some((line) => line.includes(ep1.id) && line.endsWith('· Deploy FAKE title')), true, 'hit line carries the folded title');
  assert.equal(sl.some((line) => line.endsWith('· Rule FAKE rule title') && line.includes('· boundary ·')), true, 'boundary title folded on the hit line');
  assert.equal(sl.some((line) => line.endsWith('· Archive FAKE action title') && line.includes('· episode ·')), true, 'second episode title folded');
  const sJson = JSON.parse(String(run(['search', 'FAKE', '--all', '--json'], home).stdout));
  assert.equal(sJson.hits.find((h) => h.id === ep1.id).title, 'Deploy\nFAKE title', 'search --json still raw');
  const rv = run(['review', '--all'], home);
  assert.equal(rv.status, 0, rv.stderr);
  const rl = lines(rv);
  for (const label of INJECTED) assert.equal(rl.includes(label), false, `review has no injected line ${label}`);
  assert.equal(rl.includes(`  archived  ${arc1.id} · episode · Old FAKE archived title`), true);
  assert.equal(lines(rv).length, 5, 'review has the same 5 lines as healthy output');
  const jn = run(['journal', '--days=1'], home);
  assert.equal(jn.status, 0, jn.stderr);
  const jl = lines(jn);
  for (const label of INJECTED) assert.equal(jl.includes(label), false, `journal has no injected line ${label}`);
  assert.equal(jl.some((line) => line.includes('Deploy FAKE title')), true, 'journal table line carries the folded title');
  assert.equal(jl.some((line) => line.includes('Rule FAKE rule title')), true, 'journal table line carries the folded rule title');
  assert.equal(jl.some((line) => line.includes('Deploy')), true);
  assert.equal(jl.filter((line) => line.includes('Deploy FAKE title')).length >= 1, true, 'at least one table row carries it');
  assert.equal(jl.some((line) => line.trimEnd().endsWith('Deploy')), false, 'no table row is left broken at the old newline');
  for (const line of jl.filter((l) => l.includes('Deploy'))) assert.equal(line.trimEnd().endsWith('Deploy FAKE title'), true, 'every Deploy row is the whole folded title');
});

test('archive/restore/release-quarantine confirmations and the boundary-op view fold titles and constraints', (t) => {
  const { home, ep2, arc2, rule } = fixture(t);
  const a = run(['archive', arc2.id, '--reason', 'probe-archive'], home);
  assert.equal(a.status, 0, a.stderr);
  const al = lines(a);
  assert.equal(al[0], `archive · ${arc2.id} · episode · Archive FAKE action title`);
  for (const label of INJECTED) assert.equal(al.includes(label), false, `archive confirmation has no injected line ${label}`);
  assert.equal(al.length, 3, 'archive confirmation stays two lines plus the trailing empty split');
  const rs = run(['restore', arc2.id, '--reason', 'probe-restore'], home);
  assert.equal(rs.status, 0, rs.stderr);
  assert.equal(lines(rs)[0], `restore · ${arc2.id} · episode · Archive FAKE action title`);
  assert.equal(lines(rs).length, 3);
  const q = run(['release-quarantine', ep2.id], home);
  assert.equal(q.status, 0, q.stderr);
  assert.equal(lines(q)[0], `release-quarantine · ${ep2.id} · episode · Tabbed title and two spaces`);
  assert.equal(String(q.stdout).includes('\t'), false, 'no raw tab in the confirmation line');
  const aj = JSON.parse(String(run(['archive', arc2.id, '--json'], home).stdout));
  assert.equal(aj.entry.title, 'Archive\nFAKE action title', 'archive --json still raw');
  const b = run(['boundary-op', 'relax', '--input', JSON.stringify({ id: rule.id, addExceptions: ['read-only probe'] }), '--reason', 'probe-relax'], home);
  assert.equal(b.status, 0, b.stderr);
  const bl = lines(b);
  for (const label of INJECTED) assert.equal(bl.includes(label), false, `boundary-op view has no injected line ${label}`);
  assert.equal(bl.includes('    title: Rule FAKE rule title'), true);
  assert.equal(bl.includes('    constraint: never deploy FAKE constraint'), true);
  assert.equal(bl.includes('    exceptions: read-only probe'), true);
  assert.equal(bl.length, 7, 'boundary-op view: header + view line + title + constraint + exceptions + lineage + trailing empty');
  const bj = JSON.parse(String(run(['boundary-op', 'relax', '--input', JSON.stringify({ id: rule.id, addExceptions: ['second read-only probe'] }), '--reason', 'probe-json', '--json'], home).stdout));
  assert.equal(bj.entry.title, 'Rule\nFAKE rule title', 'boundary-op --json still raw');
  assert.equal(bj.entry.constraint, 'never deploy\nFAKE constraint');
});

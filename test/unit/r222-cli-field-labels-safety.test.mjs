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
 * Round 221 (8.6.172) — the remaining single-line labels in the operator CLI human text keep raw whitespace from
 * stored values:
 *   (a) dsh-loci show header printed stored entry.scopeLabel raw (`… · ${scope}:${scopeLabel}`); Store.write keeps
 *       scopeLabel as supplied, so "work\nFAKE scope" split the header and forged a following line.
 *   (b) dsh-loci exempt stores the operator-supplied session id and reason verbatim; the set message, the allow
 *       outcome and the listing printed them raw inside single-line labels (a newline there forged extra lines).
 *   (c) dsh-loci show tags: joins stored tags raw. Current Store.write already folds whitespace inside tags
 *       (probe: ["one\nFAKE tag", "two\t\t tag"] was stored as ["one FAKE tag", "two tag"]); the fold is defensive for
 *       legacy rows written before that cleaning, matching the host tool's tags line since 8.6.58.
 *
 * Observed on the 8.6.171 source with probe-cli-fields-r222.mjs (throwaway mkdtemp home prefix
 * loci-clifields-probe-r222-*, real Store.write, real CLI subprocesses; exit 0, own stderr 0 bytes, cleanup removed,
 * leftovers 0):
 *   show with scopeLabel "work\nFAKE scope": 22 lines / 545 chars with forged line `FAKE scope` (head ended
 *     `workspace:work`) → after 21 lines / 545 chars, head `… · active · workspace:work FAKE scope`, no forged line;
 *     healthy show stayed 20 lines / 502 chars with `… workspace:workspace` and `tags: alpha, beta`.
 *   exempt --session "sess\nFAKE session" --reason "reason\nFAKE reason": set message 5 lines / 208 chars with forged
 *     `FAKE session will never receive a memory section` → 4 lines / 208 chars, `sess FAKE session will never receive
 *     a memory section`; listing 4 lines / 41 chars with forged `FAKE session · reason` and `FAKE reason` → 2 lines /
 *     41 chars, `  sess FAKE session · reason FAKE reason`; `--allow` 3/40 with forged `FAKE session may be injected
 *     again` → 2/40 `sess FAKE session may be injected again`; `--allow` for an absent id "never-was\nFAKE absent"
 *     3/37 with forged `FAKE absent was not exempt` → 2/37 `never-was FAKE absent was not exempt`.
 * Fix (scripts/cli.mjs only, five expression edits using the existing titleLine = outlineFragment):
 *   show header titleLine(entry.scopeLabel); show tags line entry.tags.map((tag) => titleLine(tag)).join(', ');
 *   exempt listing titleLine(row.session_id) · titleLine(row.reason ?? ''); allow messages titleLine(sessionId);
 *   set message first line titleLine(sessionId). --json output keeps the raw strings.
 */
const repo = fileURLToPath(new URL('../..', import.meta.url));
const cli = join(repo, 'scripts', 'cli.mjs');
const forged = (text) => String(text).split(/\r?\n/).filter((line) => line.startsWith('FAKE '));
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-clifields-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.172' });
  const sessionId = 'r222-clifields';
  const scopes = resolveScopes({ sessionId, cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active' };
  const ep1 = store.write({ ...fields, scopeLabel: 'work\nFAKE scope', class: 'episode', title: 'CLI fields entry', body: 'Body one.', whenCondition: 'when a', attempt: 'try a', next: 'do a', outcome: 'done a', tags: ['one\nFAKE tag', 'two\t\t tag'], sourceRef: 'doc\nFAKE source' }).entry;
  const ep2 = store.write({ ...fields, scopeLabel: 'workspace', class: 'episode', title: 'Healthy entry', body: 'Body two.', whenCondition: 'when b', attempt: 'try b', next: 'do b', outcome: 'done b', tags: ['alpha', 'beta'] }).entry;
  store.close();
  const run = (args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { encoding: 'utf8', timeout: 60_000 });
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return { home, ep1, ep2, run };
}

test('dsh-loci show folds stored scopeLabel in its header; healthy show unchanged; --json keeps raw values', (t) => {
  const h = fixture(t);
  const s1 = h.run(['show', h.ep1.id]);
  assert.equal(s1.status, 0, s1.stderr);
  assert.deepEqual(forged(s1.stdout), [], 'no forged whole line from the scope label');
  const l1 = s1.stdout.split('\n');
  assert.equal(l1[0], `${h.ep1.id}@${h.ep1.revision} · episode · active · workspace:work FAKE scope`, 'show header folded scopeLabel');
  assert.equal(l1.includes('tags: one FAKE tag, two tag'), true, 'tags line renders the stored tags (Store.write already folded whitespace inside them)');
  assert.equal(l1.includes('source: doc FAKE source'), true, 'source line still folded');
  const s2 = h.run(['show', h.ep2.id]);
  assert.equal(s2.status, 0, s2.stderr);
  const l2 = s2.stdout.split('\n');
  assert.equal(l2[0], `${h.ep2.id}@${h.ep2.revision} · episode · active · workspace:workspace`, 'healthy header unchanged');
  assert.equal(l2.includes('tags: alpha, beta'), true, 'healthy tags line byte-for-byte the same');
  const j = JSON.parse(String(h.run(['show', h.ep1.id, '--json']).stdout));
  assert.equal(j.entry.scopeLabel, 'work\nFAKE scope', 'show --json returns the raw stored scopeLabel');
  assert.deepEqual(j.entry.tags, ['one FAKE tag', 'two tag'], 'show --json returns the stored tags as stored');
  assert.equal(j.entry.sourceRef, 'doc\nFAKE source');
});

test('dsh-loci exempt folds the session id and reason on its set message, listing and allow outcomes', (t) => {
  const h = fixture(t);
  const sid = 'sess\nFAKE session'; const reason = 'reason\nFAKE reason';
  const set = h.run(['exempt', '--session', sid, '--reason', reason]);
  assert.equal(set.status, 0, set.stderr);
  const setText = set.stdout + set.stderr;
  assert.deepEqual(forged(setText), [], 'no forged whole line from the set message');
  assert.equal(setText.split('\n').some((l) => l === 'sess FAKE session will never receive a memory section'), true, 'set message folded the id');
  const list = h.run(['exempt']);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(forged(list.stdout), [], 'no forged whole line from the listing');
  assert.equal(list.stdout.split('\n').includes('  sess FAKE session · reason FAKE reason'), true, 'listing folded id and reason');
  const allow = h.run(['exempt', '--session', sid, '--allow']);
  assert.equal(allow.status, 0, allow.stderr);
  const allowText = allow.stdout + allow.stderr;
  assert.deepEqual(forged(allowText), [], 'no forged whole line from the allow outcome');
  assert.equal(allowText.split('\n').some((l) => l === 'sess FAKE session may be injected again'), true, 'allow outcome folded the id');
  const absent = h.run(['exempt', '--session', 'never-was\nFAKE absent', '--allow']);
  assert.equal(absent.status, 0, absent.stderr);
  const absentText = absent.stdout + absent.stderr;
  assert.deepEqual(forged(absentText), [], 'no forged whole line from the absent outcome');
  assert.equal(absentText.split('\n').some((l) => l === 'never-was FAKE absent was not exempt'), true, 'absent outcome folded the id');
  // tab and repeated spaces fold the same way on the listing and the set message
  const tab = h.run(['exempt', '--session', 'sess\tid  two', '--reason', 'r\treason  two']);
  assert.equal(tab.status, 0, tab.stderr);
  assert.equal((tab.stdout + tab.stderr).split('\n').some((l) => l === 'sess id two will never receive a memory section'), true, 'tab and repeated spaces fold on the set message');
  const list2 = h.run(['exempt']);
  assert.equal(list2.stdout.split('\n').includes('  sess id two · r reason two'), true, 'tab and repeated spaces fold on the listing');
  assert.equal(list2.stdout.includes('\t'), false, 'no raw tab in the human listing');
});

test('dsh-loci exempt --json keeps the raw session id, reason and removed outcome; human outcome still folds', (t) => {
  const h = fixture(t);
  const sid = 'j\nFAKE j'; const reason = 'r\nFAKE r';
  const set = h.run(['exempt', '--session', sid, '--reason', reason, '--json']);
  assert.equal(set.status, 0, set.stderr);
  const sj = JSON.parse(String(set.stdout));
  assert.equal(sj.session_id, sid, 'JSON session_id raw');
  assert.equal(sj.reason, reason, 'JSON reason raw');
  const list = h.run(['exempt', '--json']);
  assert.equal(list.status, 0, list.stderr);
  const lj = JSON.parse(String(list.stdout));
  assert.equal(Array.isArray(lj), true);
  const row = lj.find((r) => r.session_id === sid);
  assert.ok(row, 'raw row present in the JSON listing');
  assert.equal(row.reason, reason, 'JSON listing reason raw');
  const human = h.run(['exempt']);
  assert.deepEqual(forged(human.stdout), [], 'human listing has no forged line');
  assert.equal(human.stdout.split('\n').includes('  j FAKE j · r FAKE r'), true, 'human listing folded the JSON-hostile row');
  const allow = h.run(['exempt', '--session', sid, '--allow', '--json']);
  assert.equal(allow.status, 0, allow.stderr);
  const aj = JSON.parse(String(allow.stdout));
  assert.equal(aj.session_id, sid, 'JSON allow outcome keeps raw session_id');
  assert.equal(aj.removed, true, 'JSON allow outcome reports removed');
  const allowHuman = h.run(['exempt', '--session', 'tab\there', '--allow']);
  assert.equal(allowHuman.status, 0, allowHuman.stderr);
  assert.equal((allowHuman.stdout + allowHuman.stderr).split('\n').some((l) => l === 'tab here was not exempt'), true, 'human allow outcome folds tab too');
});

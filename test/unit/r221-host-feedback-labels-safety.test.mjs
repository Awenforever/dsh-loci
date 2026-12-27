import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig, DEFAULTS } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { createTools } from '../../src/host/tools/tools.js';

/**
 * Round 220 (8.6.171) — the remaining host tool text labels that kept raw whitespace from stored or echoed values:
 *   (a) loci_revise feedback `still findable as:` joined stored aliases raw. Aliases come from the user-supplied
 *       `aliases` argument (strList only trims; mergeAliases only trims; max 120 chars each), so a newline/tab in an
 *       alias split the line and could forge a following line in the model-visible revise answer.
 *   (b) loci_recall head echoed the query raw inside quotes: `nothing remembered for "<query>" (clock …)`; a newline in
 *       the query text split the header.
 *   (c) the loci_get header printed stored entry.scopeLabel raw (`… · ${scope}:${scopeLabel}`); Store.write keeps
 *       scopeLabel as supplied and some writers resolve it from a workspace label, so whitespace there split the id line.
 *
 * Observed on the 8.6.170 source with probe-host-feedback-r221.mjs (throwaway mkdtemp home prefix
 * loci-feedback-probe-r221-*, real Store.write, host tools through createTools output.render; exit 0, own stderr 0
 * bytes, cleanup removed, leftovers 0):
 *   (a) aliases ["old name\nFAKE alias", "second\t\talias"]: revise text 5 lines / 341 chars with forged lines
 *       `FAKE alias, second\t\talias, aliasentry` → after 4 lines / 340 chars, `still findable as: old name FAKE alias,
 *       second alias, aliasentry`, no forged line; structured entry.aliases still holds the raw newline and tabs.
 *   (b) query "zzz\nFAKE query": recall 6 lines / 292 chars with forged line `FAKE query" (clock 1.2)` → after 5 lines /
 *       292 chars, `nothing remembered for "zzz FAKE query" (clock 1.2)`, no forged line; value.query still raw.
 *   (c) entry written with scopeLabel "work\nFAKE scope": loci_get 13 lines / 239 chars with forged line `FAKE scope`
 *       (head ended `workspace:work`) → after 12 lines / 239 chars, head `m_…@1 · episode · active ·
 *       workspace:work FAKE scope`, no forged line; structured entry.scopeLabel still raw; a Healthy entry's head stayed
 *       `… workspace:workspace` (16 lines / 356 chars) and healthy aliases `plain alias, another alias, healthyentry`
 *       (4 lines / 335 chars) byte-for-byte.
 * Fix (src/host/tools/tools.js only): the recall head uses renderLine(value.query); renderRevise maps each of the first
 * six aliases through renderLine; the renderWrite and renderGet header templates print renderLine(entry.scopeLabel).
 * renderLine is the 8.6.169 helper renderSafe(outlineFragment(value)) — whitespace folded first, escaping/guards last.
 * Structured return values, storage, body/evidence blocks and all other renderers are unchanged.
 */
function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'loci-feedback-'));
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.171' });
  const sessionId = 'r221-feedback';
  const scopes = resolveScopes({ sessionId, cwd: home });
  const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: 'workspace', trustSource: 'tool', evidence: { quote: 'observed in a test' }, status: 'active' };
  const epA = store.write({ ...fields, class: 'episode', title: 'Alias entry', body: 'Original body.', whenCondition: 'when a', attempt: 'try a', next: 'do a', outcome: 'done a' }).entry;
  const epB = store.write({ ...fields, scopeLabel: 'work\nFAKE scope', class: 'episode', title: 'Scope entry', body: 'Scope body.', whenCondition: 'when b', attempt: 'try b', next: 'do b', outcome: 'done b' }).entry;
  const epC = store.write({ ...fields, class: 'episode', title: 'Healthy entry', body: 'Healthy body.', whenCondition: 'when c', attempt: 'try c', next: 'do c', outcome: 'done c' }).entry;
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((d) => [d.name, d]));
  const execFor = { agent: { session: { id: sessionId, header: { cwd: home, agentPreset: 'ptc' } } }, signal: { aborted: false } };
  const call = async (name, args) => { const def = byName.get(name); const value = await def.execute(args, execFor); return { value, text: def.output.render({}, value)[0].text }; };
  let closed = false;
  t.after(() => { if (!closed) { closed = true; try { store.close(); } catch {} } rmSync(home, { recursive: true, force: true }); });
  return { home, store, fields, epA, epB, epC, byName, execFor, call, close: () => { if (!closed) { closed = true; try { store.close(); } catch {} } } };
}
const forged = (text) => String(text).split(/\r?\n/).filter((line) => line.startsWith('FAKE '));

test('host loci_revise folds stored aliases on the feedback line; structured aliases stay raw', async (t) => {
  const h = fixture(t);
  const bad = await h.call('loci_revise', { id: h.epA.id, action: 'modify', content: 'Rewritten body.', aliases: ['old name\nFAKE alias', 'second\t\talias'] });
  assert.deepEqual(forged(bad.text), [], 'no forged whole line in the revise answer');
  const lines = bad.text.split('\n');
  assert.equal(lines.includes('still findable as: old name FAKE alias, second alias, aliasentry'), true, 'each alias folded, inherited normalized title kept');
  assert.deepEqual(bad.value.entry.aliases, ['old name\nFAKE alias', 'second\t\talias', 'aliasentry'], 'structured aliases keep the stored newline and tabs');
  assert.equal(String(bad.text).includes('\t'), false, 'no raw tab in the revise text');
  const good = await h.call('loci_revise', { id: h.epC.id, action: 'modify', content: 'Healthy rewritten.', aliases: ['plain alias', 'another alias'] });
  assert.equal(good.text.split('\n').includes('still findable as: plain alias, another alias, healthyentry'), true, 'healthy aliases byte-for-byte the same');
});

test('host loci_recall folds the echoed query in its header; value.query stays raw', async (t) => {
  const h = fixture(t);
  const r = await h.call('loci_recall', { query: 'zzz\nFAKE query' });
  assert.deepEqual(forged(r.text), [], 'no forged whole line from the query echo');
  const lines = r.text.split('\n');
  assert.equal(/^nothing remembered for "zzz FAKE query" \(clock \d+\.\d+\)$/.test(lines[0]), true, 'header folded the newline to one space');
  assert.equal(lines.includes('nothing remembered about this; do not treat that as evidence that nothing is true'), true, 'the rest of the empty answer is unchanged');
  assert.equal(r.value.query, 'zzz\nFAKE query', 'structured query keeps the raw newline');
  const r2 = await h.call('loci_recall', { query: 'zzz\tq  two' });
  assert.equal(lines[0] !== undefined && /^nothing remembered for "zzz q two" \(clock \d+\.\d+\)$/.test(r2.text.split('\n')[0]), true, 'tab and repeated spaces in the echo fold too');
  assert.equal(String(r2.text).includes('\t'), false, 'no raw tab in the recall text');
});

test('host loci_get folds stored scopeLabel in its header, and renderWrite does the same for a written entry', async (t) => {
  const h = fixture(t);
  const g = await h.call('loci_get', { id: h.epB.id });
  assert.deepEqual(forged(g.text), [], 'no forged whole line from the scope label');
  const head = g.text.split('\n')[0];
  assert.equal(head, `${h.epB.id}@${h.epB.revision} · episode · active · workspace:work FAKE scope`, 'get header folded scopeLabel');
  assert.equal(g.value.entry.scopeLabel, 'work\nFAKE scope', 'structured scopeLabel still raw');
  const healthy = await h.call('loci_get', { id: h.epC.id });
  assert.equal(healthy.text.split('\n')[0], `${h.epC.id}@${h.epC.revision} · episode · active · workspace:workspace`, 'healthy header unchanged');
  // renderWrite header: a store wrapper returns a freshly written entry whose scopeLabel carries whitespace (a writer
  // other than loci_record could resolve such a label). The revise tool is not involved; loci_record is the real tool.
  const proxy = new Proxy(h.store, {
    get(target, prop) {
      if (prop === 'write') return (...args) => { const r = target.write(...args); r.entry.scopeLabel = 'work\nFAKE scope'; return r; };
      const v = Reflect.get(target, prop, target);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
  const defs = createTools({ store: proxy, config: (key) => DEFAULTS[key], log: undefined });
  const record = defs.find((d) => d.name === 'loci_record');
  const value = await record.execute({ class: 'episode', title: 'Fresh entry', body: 'Fresh body.', situation: 'trigger', attempt: 'try fresh', outcome: 'did fresh', next: 'do fresh', evidence: 'tool/call 1' }, h.execFor);
  const text = record.output.render({}, value)[0].text;
  assert.deepEqual(forged(text), [], 'no forged line in the write feedback');
  assert.equal(text.split('\n')[0], `saved ${value.entry.id}@1 · active · episode · workspace:work FAKE scope`, 'renderWrite header folded scopeLabel');
  const plain = await h.call('loci_get', { id: h.epA.id });
  assert.equal(plain.text.split('\n')[0].includes(' · workspace:workspace'), true, 'healthy get header unchanged');
});

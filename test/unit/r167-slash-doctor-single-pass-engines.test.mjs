import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { openTestStore } from '../helpers.mjs';
import { registerCommands } from '../../src/host/commands.js';
import { DEFAULTS } from '../../src/host/config.js';

/**
 * Round 167 (8.6.118) — `/loci doctor`: run the checks ONCE and pass the shipped `engines.dsh` range.
 *
 * Before: `case 'doctor'` called `runDoctor({ store, paths, config })` twice — once for the verdict kind and once for
 * the formatted text (two full health / duplicate / filesystem passes per invocation) — and passed no `engines`, so
 * `checkAgainstRange(hostVersion, undefined)` returned 'unknown' and a recorded host OUTSIDE the declared range was
 * printed as `[ok] host: last opened by DeepSeek Harness X (range not parsed; assumed fine)` on the slash surface,
 * while `dsh-loci doctor` (which passes MANIFEST.engines) warned `[warn] host: … outside the declared …`.
 * After: one `runDoctor({ store, paths, config, engines })` call, engines read from package.json (same field the CLI
 * uses); the verdict and the printed report come from the same object. The manifest is read at module load.
 */
const MANIFEST = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function setup(t) {
  const opened = openTestStore(t);
  const defs = [];
  const ctx = { get: (name) => (name === 'commands' ? { register: (def) => { defs.push(def); return () => {}; } } : undefined) };
  const dispose = registerCommands(ctx, { store: opened.store, paths: opened.paths, config: (key) => DEFAULTS[key], log: undefined });
  const def = defs.find((d) => d.name === 'loci');
  const agent = { session: { id: 'r167-agent', header: { cwd: opened.home } } };
  const slash = async (rawInput) => def.handler({ rawInput, agent });
  let healthCalls = 0;
  const realHealth = opened.store.health.bind(opened.store);
  opened.store.health = (...args) => { healthCalls += 1; return realHealth(...args); };
  return { ...opened, slash, dispose, healthCalls: () => healthCalls };
}
function hostLine(text) {
  return text.split('\n').find((l) => l.includes(' host: ')) ?? '';
}

test('slash /loci doctor runs runDoctor exactly once per invocation (one store.health pass, not two) and its verdict/text agree', async (t) => {
  const h = setup(t);
  try {
    const before = h.healthCalls();
    const first = await h.slash('doctor');
    const afterFirst = h.healthCalls();
    assert.equal(first.kind, 'success', 'a healthy store with a warning host row is still a success verdict');
    assert.equal(first.text.startsWith('loci doctor:'), true, first.text.slice(0, 80));
    assert.equal(afterFirst - before, 1, 'one /loci doctor call performs exactly one full doctor pass (old code: 2)');
    const second = await h.slash('doctor');
    assert.equal(second.kind, 'success');
    assert.equal(h.healthCalls() - afterFirst, 1, 'every invocation is one pass');
    assert.equal(first.text, second.text, 'two consecutive reports on an unchanged store are identical');
  } finally {
    h.dispose();
  }
});

test('slash /loci doctor passes the shipped engines range: a recorded host outside the declared range warns (not "ok / range not parsed"), and a host inside the range is ok inside that range', async (t) => {
  const h = setup(t);
  try {
    // Outside the real shipped range (engines.dsh = ">=0.2.2-rc.1 <0.4.0-0" at 8.6.118)
    assert.ok(typeof MANIFEST.engines?.dsh === 'string' && MANIFEST.engines.dsh.length > 0, 'package.json carries engines.dsh');
    h.store.hostVersion = '0.9.9';
    const outside = await h.slash('doctor');
    assert.equal(outside.kind, 'success', 'doctor status warn is a success verdict (only fail maps to error)');
    assert.ok(outside.text.includes(`[warn] host: last opened by DeepSeek Harness 0.9.9, outside the declared ${MANIFEST.engines.dsh}`), hostLine(outside.text));
    assert.equal(outside.text.includes('range not parsed; assumed fine'), false, 'the outside-range host must not be excused as an unparsed range');
    assert.equal(outside.text.includes('loci doctor: warn'), true, 'summary reflects the warning status');
    // Inside the real shipped range
    h.store.hostVersion = '0.2.2-rc.3';
    const inside = await h.slash('doctor');
    assert.equal(inside.kind, 'success');
    assert.ok(inside.text.includes(`[ok] host: last opened by DeepSeek Harness 0.2.2-rc.3 (inside ${MANIFEST.engines.dsh})`), hostLine(inside.text));
    assert.equal(inside.text.includes('outside the declared'), false);
    // A host without a recorded version still warns with the declared range named (not "unknown")
    h.store.hostVersion = undefined;
    h.store.db.prepare("DELETE FROM meta WHERE key = 'host_version'").run();
    const unrecorded = await h.slash('doctor');
    assert.ok(unrecorded.text.includes(`[warn] host: not recorded yet; this build declares engines.dsh ${MANIFEST.engines.dsh}`), hostLine(unrecorded.text));
    assert.equal(unrecorded.text.includes('engines.dsh unknown'), false);
  } finally {
    h.dispose();
  }
});

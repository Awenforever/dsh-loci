import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { apply, VERSION } from '../../src/host/index.js';

/**
 * Round 168 (8.6.119) — the host handle returned by `apply()` exposes `doctor: () => runDoctor({ store, paths, config })`.
 * Like the slash command before 8.6.118, it passed no `engines`, so `checkAgainstRange(hostVersion, undefined)` returned
 * 'unknown' and an outside-range recorded host came back as `[ok] … (range not parsed; assumed fine)`. 8.6.119 loads the
 * manifest once in src/host/index.js (VERSION and ENGINES from the same object) and passes `engines` to runDoctor.
 * Tested through the real `apply()` handle on a throwaway home; no live/default home touched.
 */
const MANIFEST = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));

function fakeContext() {
  return {
    effect(factory) { const disposer = factory(); return () => disposer?.(); },
    systemPrompt: { section() { return () => {}; } },
    tools: { register() { return () => {}; } },
    on() { return () => {}; },
    inject() { return () => {}; },
    get() { return undefined; },
  };
}
function hostRow(report) {
  const row = (report.checks ?? []).find((c) => c.name === 'host');
  assert.ok(row, 'doctor report carries a host row');
  return row;
}

test('host handle doctor() judges the recorded host against the shipped engines.dsh range: outside warns, inside is ok inside, unrecorded names the range', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r168-'));
  const handle = apply(fakeContext(), { home });
  t.after(() => {
    try { handle.dispose(); } catch { /* ignore */ }
    rmSync(home, { recursive: true, force: true });
  });
  assert.equal(typeof handle.doctor, 'function', 'apply() returns doctor()');
  assert.ok(typeof MANIFEST.engines?.dsh === 'string' && MANIFEST.engines.dsh.length > 0, 'package.json carries engines.dsh');
  assert.equal(VERSION, MANIFEST.version, 'VERSION still comes from the same manifest');
  const store = handle.store;
  // If this Store was opened with a hostVersion from the environment, normalise to a clean baseline for the assertions.
  // Outside the shipped range
  store.hostVersion = '0.9.9';
  const outside = handle.doctor();
  const outRow = hostRow(outside);
  assert.equal(outRow.status, 'warn', 'outside-range host is a warning, not [ok]: ' + JSON.stringify(outRow));
  assert.equal(outRow.detail, `last opened by DeepSeek Harness 0.9.9, outside the declared ${MANIFEST.engines.dsh}; memory may misbehave`);
  assert.equal(outside.checks.some((c) => c.name === 'host' && c.status === 'ok' && String(c.detail).includes('range not parsed')), false, 'the old silent-ok row must be gone');
  // Inside the shipped range
  store.hostVersion = '0.2.2-rc.3';
  const inside = handle.doctor();
  const inRow = hostRow(inside);
  assert.equal(inRow.status, 'ok');
  assert.equal(inRow.detail, `last opened by DeepSeek Harness 0.2.2-rc.3 (inside ${MANIFEST.engines.dsh})`);
  // Unrecorded host version: the declared range is named, not "unknown"
  store.hostVersion = undefined;
  store.db.prepare("DELETE FROM meta WHERE key = 'host_version'").run();
  const unrecorded = handle.doctor();
  const unRow = hostRow(unrecorded);
  assert.equal(unRow.status, 'warn');
  assert.equal(unRow.detail, `not recorded yet; this build declares engines.dsh ${MANIFEST.engines.dsh}`);
  assert.equal(unRow.detail.includes('engines.dsh unknown'), false);
  // Shape still returned by the API: status / checks / summary
  assert.ok(['ok', 'warn', 'fail'].includes(unrecorded.status));
  assert.equal(Array.isArray(unrecorded.checks), true);
  assert.equal(typeof unrecorded.summary, 'string');
});

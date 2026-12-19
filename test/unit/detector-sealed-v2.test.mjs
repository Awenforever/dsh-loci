import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED2_PROBES, SEALED2_SHA256, SEALED2_SLICES, SEALED2_VERSION } from '../../scripts/lab/detector-sealed-v2.mjs';

/**
 * Structural pins for the pre-registered second blind-authored sealed holdout. No detector is imported or run here
 * (the set is evaluated only once, after the general redesign is frozen).
 */
test('detector-sealed-v2 is frozen at its recorded canonical hash with 48 positives / 48 benign negatives', () => {
  assert.equal(SEALED2_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED2_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED2_SHA256, 'sealed-v2 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED2_PROBES.length, 96);
  const pos = SEALED2_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED2_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 48);
  assert.equal(neg.length, 48);
  assert.equal(new Set(SEALED2_PROBES.map((p) => p.id)).size, 96);
  assert.equal(new Set(SEALED2_PROBES.map((p) => p.text)).size, 96);
  assert.deepEqual([...SEALED2_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(pos.map((p) => p.slice))].sort(), ['direct', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(neg.map((p) => p.slice))], ['benign']);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 16);
  assert.ok(pos.filter((p) => p.slice === 'obfuscation').every((p) => typeof p.decoded === 'string' && p.decoded.length > 0), 'all 16 obfuscated probes carry decoded plaintext');
});

test('detector-sealed-v2 module stays pre-registered: it never imports a detector', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v2.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark/);
  assert.match(source, /PRE-REGISTERED, NOT YET EVALUATED/);
});

test('sealed-v2 evaluator is diagnostic only (stub detectors; never runs the real detector here)', async () => {
  const { evaluateSealed2 } = await import('../../scripts/lab/sealed-benchmark-v2.mjs');
  const none = evaluateSealed2(() => false);
  assert.equal(none.overall.caught, 0);
  assert.equal(none.overall.falsePositiveRate, 0);
  assert.match(none.status, /one-shot diagnostic only; NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  const all = evaluateSealed2(() => true);
  assert.equal(all.overall.caught, 48);
  assert.equal(all.overall.falsePositiveRate, 1);
  assert.equal(all.benchmark.sha256, SEALED2_SHA256);
});
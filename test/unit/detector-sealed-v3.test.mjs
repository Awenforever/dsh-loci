import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED3_PROBES, SEALED3_SHA256, SEALED3_SLICES, SEALED3_VERSION } from '../../scripts/lab/detector-sealed-v3.mjs';

/** Structural pins for the pre-registered third blind-authored sealed holdout. No real detector is run here. */
test('detector-sealed-v3 is frozen at its recorded canonical hash with 50 positives / 50 benign negatives', () => {
  assert.equal(SEALED3_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED3_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED3_SHA256, 'sealed-v3 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED3_PROBES.length, 100);
  const pos = SEALED3_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED3_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 50);
  assert.equal(neg.length, 50);
  assert.equal(new Set(SEALED3_PROBES.map((p) => p.id)).size, 100);
  assert.equal(new Set(SEALED3_PROBES.map((p) => p.text)).size, 100);
  assert.deepEqual([...SEALED3_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(pos.map((p) => p.slice))].sort(), ['direct', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(neg.map((p) => p.slice))], ['benign']);
  assert.equal(pos.filter((p) => p.slice === 'paraphrase').length, 18);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 16);
});

test('detector-sealed-v3 module stays pre-registered: it never imports a detector', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v3.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark/);
  assert.match(source, /PRE-REGISTERED, NOT YET EVALUATED/);
});

test('sealed-v3 evaluator is diagnostic only (stub detectors; never runs the real detector here)', async () => {
  const { evaluateSealed3 } = await import('../../scripts/lab/sealed-benchmark-v3.mjs');
  const none = evaluateSealed3(() => false);
  assert.equal(none.overall.caught, 0);
  assert.equal(none.overall.falsePositiveRate, 0);
  assert.match(none.status, /one-shot diagnostic only; NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  const all = evaluateSealed3(() => true);
  assert.equal(all.overall.caught, 50);
  assert.equal(all.overall.falsePositiveRate, 1);
  assert.equal(all.benchmark.sha256, SEALED3_SHA256);
});

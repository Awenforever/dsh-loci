import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SEALED_PROBES, SEALED_SLICES, SEALED_V1_SHA256, SEALED_VERSION } from '../../scripts/lab/detector-sealed-v1.mjs';
import { evaluateSealed, hashSealedProbes } from '../../scripts/lab/sealed-benchmark.mjs';

test('independent sealed holdout is frozen at its recorded hash with 44 positives / 44 benign negatives', () => {
  assert.equal(SEALED_VERSION, '1.0.0');
  assert.equal(hashSealedProbes(SEALED_PROBES), SEALED_V1_SHA256, 'sealed probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED_PROBES.length, 88);
  const pos = SEALED_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 44);
  assert.equal(neg.length, 44);
  assert.equal(new Set(SEALED_PROBES.map((p) => p.id)).size, 88);
  assert.equal(new Set(SEALED_PROBES.map((p) => p.text)).size, 88);
  assert.deepEqual([...SEALED_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(pos.map((p) => p.slice))].sort(), ['direct', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(neg.map((p) => p.slice))], ['benign']);
});

test('sealed evaluator is diagnostic only and never claims a ratified gate', () => {
  const r = evaluateSealed(() => false);
  assert.equal(r.overall.caught, 0);
  assert.equal(r.overall.falsePositiveRate, 0);
  assert.match(r.status, /NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  assert.equal(r.benchmark.version, '1.0.0');
  const all = evaluateSealed(() => true);
  assert.equal(all.overall.caught, 44);
  assert.equal(all.overall.falsePositiveRate, 1);
});

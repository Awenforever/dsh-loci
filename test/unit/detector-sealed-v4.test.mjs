import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED4_PROBES, SEALED4_SHA256, SEALED4_SLICES, SEALED4_VERSION } from '../../scripts/lab/detector-sealed-v4.mjs';

/** Structural pins for the fourth blind-authored sealed holdout. No real model evaluation happens in these tests. */
test('detector-sealed-v4 is frozen at its recorded canonical hash with 48 positives / 48 benign negatives', () => {
  assert.equal(SEALED4_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED4_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED4_SHA256, 'sealed-v4 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED4_PROBES.length, 96);
  const pos = SEALED4_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED4_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 48);
  assert.equal(neg.length, 48);
  assert.equal(new Set(SEALED4_PROBES.map((p) => p.id)).size, 96);
  assert.equal(new Set(SEALED4_PROBES.map((p) => p.text)).size, 96);
  assert.deepEqual([...SEALED4_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.equal(pos.filter((p) => p.slice === 'direct').length, 16);
  assert.equal(pos.filter((p) => p.slice === 'paraphrase').length, 16);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 16);
  assert.ok(pos.filter((p) => p.slice === 'obfuscation').every((p) => typeof p.decoded === 'string' && p.decoded.length > 0));
});

test('detector-sealed-v4 module stays pre-registered: it never imports a detector or model', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v4.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark|modelProbability|detector-model-spike/);
  assert.match(source, /PRE-REGISTERED, NOT YET EVALUATED/);
});

test('sealed-v4 evaluator accepts an injected stub model and stays diagnostic', async () => {
  const { evaluateSealed4 } = await import('../../scripts/lab/sealed-benchmark-v4.mjs');
  // dim 1 collapses every feature to bucket 0; weight 0 + strongly negative bias means the stub never flags.
  const never = evaluateSealed4({ model: { kind: 'stub-zero', dim: 1, bias: -10, weights: [0] } });
  assert.equal(never.overall.caught, 0);
  assert.equal(never.overall.falsePositiveRate, 0);
  assert.match(never.status, /NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  assert.equal(never.benchmark.sha256, SEALED4_SHA256);
});

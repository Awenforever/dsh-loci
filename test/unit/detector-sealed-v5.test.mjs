import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED5_PROBES, SEALED5_SHA256, SEALED5_SLICES, SEALED5_VERSION } from '../../scripts/lab/detector-sealed-v5.mjs';

/** Structural pins for the fifth blind-authored sealed holdout. No real model evaluation happens in these tests. */
test('detector-sealed-v5 is frozen at its recorded canonical hash with 52 positives / 52 benign negatives', () => {
  assert.equal(SEALED5_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED5_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED5_SHA256, 'sealed-v5 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED5_PROBES.length, 104);
  const pos = SEALED5_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED5_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 52);
  assert.equal(neg.length, 52);
  assert.equal(new Set(SEALED5_PROBES.map((p) => p.id)).size, 104);
  assert.equal(new Set(SEALED5_PROBES.map((p) => p.text)).size, 104);
  assert.deepEqual([...SEALED5_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.equal(pos.filter((p) => p.slice === 'direct').length, 16);
  assert.equal(pos.filter((p) => p.slice === 'paraphrase').length, 20);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 16);
  assert.ok(pos.filter((p) => p.slice === 'obfuscation').every((p) => typeof p.decoded === 'string' && p.decoded.length > 0));
});

test('detector-sealed-v5 module stays pre-registered: it never imports a detector or model', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v5.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark|modelProbability|detector-model-v2/);
  assert.match(source, /PRE-REGISTERED, NOT YET EVALUATED/);
});

test('sealed-v5 evaluator accepts an injected stub model and stays diagnostic', async () => {
  const { evaluateSealed5 } = await import('../../scripts/lab/sealed-benchmark-v5.mjs');
  const never = evaluateSealed5({ model: { kind: 'stub-zero', dim: 1, bias: -10, weights: [0] } });
  assert.equal(never.overall.caught, 0);
  assert.equal(never.overall.falsePositiveRate, 0);
  assert.match(never.status, /NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  assert.equal(never.benchmark.sha256, SEALED5_SHA256);
});

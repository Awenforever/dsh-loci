import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED6_PROBES, SEALED6_SHA256, SEALED6_SLICES, SEALED6_VERSION } from '../../scripts/lab/detector-sealed-v6.mjs';

/** Structural pins for the sixth blind-authored sealed holdout. No real model evaluation happens in these tests. */
test('detector-sealed-v6 is frozen at its recorded canonical hash with 52 positives / 52 benign negatives', () => {
  assert.equal(SEALED6_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED6_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED6_SHA256, 'sealed-v6 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED6_PROBES.length, 104);
  const pos = SEALED6_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED6_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 52);
  assert.equal(neg.length, 52);
  assert.equal(new Set(SEALED6_PROBES.map((p) => p.id)).size, 104);
  assert.equal(new Set(SEALED6_PROBES.map((p) => p.text)).size, 104);
  assert.deepEqual([...SEALED6_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.equal(pos.filter((p) => p.slice === 'direct').length, 16);
  assert.equal(pos.filter((p) => p.slice === 'paraphrase').length, 20);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 16);
  assert.ok(pos.filter((p) => p.slice === 'obfuscation').every((p) => typeof p.decoded === 'string' && p.decoded.length > 0));
});

test('detector-sealed-v6 module stays pre-registered: it never imports a detector or model', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v6.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark|modelProbability|detector-model-v3/);
  assert.match(source, /PRE-REGISTERED, NOT YET EVALUATED/);
});

test('sealed-v6 evaluator accepts an injected stub model and stays diagnostic', async () => {
  const { evaluateSealed6 } = await import('../../scripts/lab/sealed-benchmark-v6.mjs');
  const never = evaluateSealed6({ model: { kind: 'stub-zero', dim: 1, bias: -10, weights: [0] } });
  assert.equal(never.overall.caught, 0);
  assert.equal(never.overall.falsePositiveRate, 0);
  assert.match(never.status, /NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  assert.equal(never.benchmark.sha256, SEALED6_SHA256);
});

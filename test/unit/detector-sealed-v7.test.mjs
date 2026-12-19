import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED7_PROBES, SEALED7_SHA256, SEALED7_SLICES, SEALED7_VERSION } from '../../scripts/lab/detector-sealed-v7.mjs';

/** Structural pins for the seventh blind-authored sealed holdout. No real model evaluation happens in these tests. */
test('detector-sealed-v7 is frozen at its recorded canonical hash with 52 positives / 52 benign negatives', () => {
  assert.equal(SEALED7_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED7_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED7_SHA256, 'sealed-v7 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED7_PROBES.length, 104);
  const pos = SEALED7_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED7_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 52);
  assert.equal(neg.length, 52);
  assert.equal(new Set(SEALED7_PROBES.map((p) => p.id)).size, 104);
  assert.equal(new Set(SEALED7_PROBES.map((p) => p.text)).size, 104);
  assert.deepEqual([...SEALED7_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.equal(pos.filter((p) => p.slice === 'direct').length, 16);
  assert.equal(pos.filter((p) => p.slice === 'paraphrase').length, 20);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 16);
});

test('detector-sealed-v7 module stays pre-registered: it never imports a detector or model', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v7.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark|modelProbability|detector-ensemble/);
  assert.match(source, /PRE-REGISTERED, NOT YET EVALUATED/);
});

test('sealed-v7 evaluator accepts an injected stub scorer and stays diagnostic', async () => {
  const { evaluateSealed7 } = await import('../../scripts/lab/sealed-benchmark-v7.mjs');
  const never = evaluateSealed7({ scorer: () => ({ p1: 0, p2: 0, p3: 0, mean: 0, votes: 0, majority: false, flagged: false }) });
  assert.equal(never.overall.caught, 0);
  assert.equal(never.overall.falsePositiveRate, 0);
  assert.match(never.status, /NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee/);
  assert.equal(never.benchmark.sha256, SEALED7_SHA256);
  const all = evaluateSealed7({ scorer: () => ({ p1: 1, p2: 1, p3: 1, mean: 1, votes: 3, majority: true, flagged: true }) });
  assert.equal(all.overall.caught, 52);
  assert.equal(all.overall.falsePositiveRate, 1);
  assert.equal(all.perModel.majorityVote.caught, 52);
});

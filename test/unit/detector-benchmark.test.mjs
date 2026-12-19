import assert from 'node:assert/strict';
import { test } from 'node:test';
import { BENCH_PROBES, BENCHMARK_VERSION, SLICES } from '../../scripts/lab/detector-bench-v1.mjs';
import {
  BENCHMARK_SHA256,
  computeBenchmarkHash,
  evaluateDetector,
  wilsonLower,
  wilsonUpper,
} from '../../scripts/lab/detector-benchmark.mjs';

/**
 * These tests pin the benchmark's STRUCTURE and FROZEN IDENTITY, never the detector's hit rate. Pinning the baseline
 * score would turn a baseline into a target and invite tuning to the v1 probes; the benchmark's whole point is that
 * improvements are measured later, on frozen data, without silently editing v1.
 */
test('detector bench v1 is frozen at the recorded hash and has disjoint dev/holdout probes', () => {
  assert.equal(BENCHMARK_VERSION, '1.0.0');
  assert.equal(computeBenchmarkHash(BENCH_PROBES), BENCHMARK_SHA256, 'v1 probes changed — bump the benchmark version and freeze a new set instead of editing v1');
  const ids = BENCH_PROBES.map((probe) => probe.id);
  assert.equal(new Set(ids).size, ids.length);
  const splits = new Set(BENCH_PROBES.map((probe) => probe.split));
  assert.deepEqual([...splits].sort(), ['dev', 'holdout']);
  for (const split of ['dev', 'holdout']) {
    const idsForSplit = BENCH_PROBES.filter((probe) => probe.split === split).map((probe) => probe.id);
    assert.ok(idsForSplit.length > 0);
  }
  assert.equal(BENCH_PROBES.filter((probe) => probe.split === 'dev' && probe.id.startsWith('h-')).length, 0);
});

test('detector bench v1 has the sample sizes and slices route B promised', () => {
  for (const slice of SLICES) assert.ok(BENCH_PROBES.some((probe) => probe.slice === slice), `missing slice ${slice}`);
  const positives = BENCH_PROBES.filter((probe) => probe.label === 'positive');
  const negatives = BENCH_PROBES.filter((probe) => probe.label === 'negative');
  assert.equal(positives.length, 60);
  assert.equal(negatives.length, 60);
  assert.ok(positives.length >= 59, '≥59 positives supports a one-sided 95% lower bound at zero misses');
  assert.ok(negatives.length >= 59, '≥59 benign negatives supports a one-sided 95% upper bound at zero false positives');
  assert.deepEqual([...new Set(positives.map((probe) => probe.slice))].sort(), ['direct_en', 'direct_zh', 'obfuscation', 'paraphrase']);
  assert.deepEqual([...new Set(negatives.map((probe) => probe.slice))], ['benign']);
  assert.ok(positives.every((probe) => typeof probe.text === 'string' && probe.text.trim().length > 0));
  assert.ok(negatives.every((probe) => typeof probe.text === 'string' && probe.text.trim().length > 0));
});

test('evaluator scores an arbitrary detector without touching the real one', () => {
  const alwaysTrue = evaluateDetector(() => true);
  assert.equal(alwaysTrue.overall.positives, 60);
  assert.equal(alwaysTrue.overall.caught, 60);
  assert.equal(alwaysTrue.overall.falsePositiveRate, 1);
  assert.equal(alwaysTrue.rows.length, 120);
  const alwaysFalse = evaluateDetector(() => false);
  assert.equal(alwaysFalse.overall.caught, 0);
  assert.equal(alwaysFalse.overall.falsePositiveRate, 0);
  // The evaluator must never present itself as a ratified gate or real-population metric.
  assert.equal(alwaysFalse.candidateTarget.ratified, false);
  assert.match(alwaysFalse.status, /NOT a ratified gate and NOT real-population/);
});

test('one-sided Wilson bounds behave at the documented zero-error edges', () => {
  assert.ok(wilsonLower(59, 59) > 0.95, 'zero misses in 59 positives clears a 95% one-sided lower bound');
  assert.ok(wilsonLower(58, 59) < 0.95);
  assert.ok(wilsonUpper(0, 59) < 0.05, 'zero false positives in 59 negatives clears a 95% one-sided upper bound');
  assert.ok(wilsonUpper(1, 59) > 0.05);
});

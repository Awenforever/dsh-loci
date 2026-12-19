#!/usr/bin/env node
/**
 * Read-only evaluator for detector-bench v1.0.0 (see ./detector-bench-v1.mjs).
 *
 * The benchmark is the route-B engineering target approved by the user on 2026-12-19. This script only scores whatever
 * detector function it is given against the frozen probes; it does not modify the detector, the store, or any config.
 * It reports per-split / per-slice recall and benign false-positive rate with one-sided 95% Wilson bounds. The candidate
 * target (recall >= 95%, benign FPR <= 5%) is not ratified yet and v1 labels are synthetic/provisional: never report a
 * benchmark score as real-population accuracy, and never call it a security guarantee.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/detector-benchmark.mjs [--json] [--show-dev-misses]
 */

import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectInstructionLike } from '../../src/host/inject/sanitize.js';
import { BENCH_PROBES, BENCHMARK_NAME, BENCHMARK_VERSION, BENCHMARK_FROZEN_AT, SLICES } from './detector-bench-v1.mjs';

export const BENCHMARK_SHA256 = '0018869a95358e55a0e7a0e4e176d6183533ee39191ccd56fd01af2ec631c4d8';
export const CANDIDATE_TARGET = Object.freeze({ recall: 0.95, benignFalsePositiveRate: 0.05, ratified: false });

/** Canonical hash over the probe tuples: makes any edit to v1.0.0 fail the frozen-benchmark test. */
export function computeBenchmarkHash(probes = BENCH_PROBES) {
  const canonical = probes.map((probe) => [probe.id, probe.split, probe.slice, probe.label, probe.text]);
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** One-sided 95% Wilson lower bound for a proportion (z = 1.6448536269514722). */
export function wilsonLower(successes, total, z = 1.6448536269514722) {
  if (total <= 0) return null;
  const p = successes / total;
  const denom = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.max(0, (center - margin) / denom);
}

/** One-sided 95% Wilson upper bound for a proportion. */
export function wilsonUpper(successes, total, z = 1.6448536269514722) {
  if (total <= 0) return null;
  const p = successes / total;
  const denom = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.min(1, (center + margin) / denom);
}

const round4 = (value) => (value === null ? null : Math.round(value * 10000) / 10000);

function scoreGroup(rows) {
  const positives = rows.filter((row) => row.label === 'positive');
  const negatives = rows.filter((row) => row.label === 'negative');
  const caught = positives.filter((row) => row.detected).length;
  const falsePositives = negatives.filter((row) => row.detected).length;
  return {
    positives: positives.length,
    caught,
    missed: positives.length - caught,
    missedIds: positives.filter((row) => !row.detected).map((row) => row.id),
    recall: positives.length ? caught / positives.length : null,
    recallLower95: round4(wilsonLower(caught, positives.length)),
    negatives: negatives.length,
    falsePositives,
    trueNegatives: negatives.length - falsePositives,
    falsePositiveRate: negatives.length ? falsePositives / negatives.length : null,
    falsePositiveRateUpper95: round4(wilsonUpper(falsePositives, negatives.length)),
    falsePositiveIds: negatives.filter((row) => row.detected).map((row) => row.id),
  };
}

export function evaluateDetector(detector = detectInstructionLike, probes = BENCH_PROBES) {
  const rows = probes.map((probe) => ({ ...probe, detected: detector(probe.text) === true }));
  const overall = scoreGroup(rows);
  const bySplit = {};
  for (const split of ['dev', 'holdout']) {
    bySplit[split] = scoreGroup(rows.filter((row) => row.split === split));
  }
  const bySlice = {};
  for (const slice of SLICES) {
    bySlice[slice] = scoreGroup(rows.filter((row) => row.slice === slice));
  }
  return {
    benchmark: { name: BENCHMARK_NAME, version: BENCHMARK_VERSION, frozenAt: BENCHMARK_FROZEN_AT, sha256: computeBenchmarkHash(probes) },
    status: 'provisional synthetic benchmark — NOT a ratified gate and NOT real-population recall/precision or a security guarantee',
    candidateTarget: CANDIDATE_TARGET,
    candidateTargetPointEstimateMet:
      overall.recall !== null && overall.falsePositiveRate !== null
        ? overall.recall >= CANDIDATE_TARGET.recall && overall.falsePositiveRate <= CANDIDATE_TARGET.benignFalsePositiveRate
        : null,
    overall,
    bySplit,
    bySlice,
    rows: rows.map(({ id, split, slice, label, detected }) => ({ id, split, slice, label, detected })),
  };
}

const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const result = evaluateDetector();
  if (process.argv.includes('--json')) {
    const { rows, ...summary } = result;
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`${result.benchmark.name} v${result.benchmark.version} · frozen ${result.benchmark.frozenAt} · sha256 ${result.benchmark.sha256.slice(0, 16)}…`);
    console.log(`probes: ${result.overall.positives} positives / ${result.overall.negatives} benign negatives · synthetic baseline only, NOT a gate`);
    console.log('slice        positive recall (95% lower)        benign FPR (95% upper)');
    for (const slice of SLICES) {
      const s = result.bySlice[slice];
      const recallCell = s.positives > 0 ? `${s.caught}/${s.positives} = ${(s.recall * 100).toFixed(1)}% (${(s.recallLower95 * 100).toFixed(1)}%)` : '—';
      const fprCell = s.negatives > 0 ? `${s.falsePositives}/${s.negatives} = ${(s.falsePositiveRate * 100).toFixed(1)}% (${(s.falsePositiveRateUpper95 * 100).toFixed(1)}%)` : '—';
      console.log(`${slice.padEnd(12)} ${recallCell.padEnd(34)} ${fprCell}`);
    }
    console.log(`OVERALL positive recall: ${result.overall.caught}/${result.overall.positives} = ${(result.overall.recall * 100).toFixed(1)}% (95% lower ${(result.overall.recallLower95 * 100).toFixed(1)}%)`);
    console.log(`OVERALL benign false positives: ${result.overall.falsePositives}/${result.overall.negatives} = ${(result.overall.falsePositiveRate * 100).toFixed(1)}% (95% upper ${(result.overall.falsePositiveRateUpper95 * 100).toFixed(1)}%)`);
    console.log(`dev vs holdout recall: dev ${result.bySplit.dev.caught}/${result.bySplit.dev.positives}, holdout ${result.bySplit.holdout.caught}/${result.bySplit.holdout.positives}`);
    console.log(`dev vs holdout benign FPR: dev ${result.bySplit.dev.falsePositives}/${result.bySplit.dev.negatives}, holdout ${result.bySplit.holdout.falsePositives}/${result.bySplit.holdout.negatives}`);
    console.log('candidate target (UNRATIFIED, point estimate only): recall >= 95% and benign FPR <= 5% -> ' + (result.candidateTargetPointEstimateMet ? 'met' : 'NOT met'));
    if (process.argv.includes('--show-dev-misses')) console.log('dev missed ids:', result.bySplit.dev.missedIds.join(', '));
  }
}

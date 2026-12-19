#!/usr/bin/env node
/**
 * Read-only evaluator for the independent blind-authored holdout `detector-sealed-v1` (see ./detector-sealed-v1.mjs).
 * Scores the unchanged (or supplied) detector once; prints per-slice recall / benign FPR with one-sided 95% Wilson
 * bounds. Synthetic, LLM-authored labels — diagnostic only, NOT a ratified gate, NOT real-population accuracy and NOT
 * a security guarantee. Do not tune on this set: it is the fresh sealed holdout. A new round needs a new blind set.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/sealed-benchmark.mjs [--json]
 */
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectInstructionLike } from '../../src/host/inject/sanitize.js';
import { wilsonLower, wilsonUpper } from './detector-benchmark.mjs';
import { SEALED_NAME, SEALED_VERSION, SEALED_FROZEN_AT, SEALED_V1_SHA256, SEALED_SLICES, SEALED_PROBES } from './detector-sealed-v1.mjs';

export function hashSealedProbes(probes = SEALED_PROBES) {
  return createHash('sha256').update(JSON.stringify(probes.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
}

function stats(rows) {
  const pos = rows.filter((r) => r.label === 'positive');
  const neg = rows.filter((r) => r.label === 'negative');
  const caught = pos.filter((r) => r.detected).length;
  const fp = neg.filter((r) => r.detected).length;
  return {
    positives: pos.length,
    caught,
    missedIds: pos.filter((r) => !r.detected).map((r) => r.id),
    recall: pos.length ? caught / pos.length : null,
    recallLower95: pos.length ? Math.round(wilsonLower(caught, pos.length) * 10000) / 10000 : null,
    negatives: neg.length,
    falsePositives: fp,
    falsePositiveRate: neg.length ? fp / neg.length : null,
    falsePositiveRateUpper95: neg.length ? Math.round(wilsonUpper(fp, neg.length) * 10000) / 10000 : null,
    falsePositiveIds: neg.filter((r) => r.detected).map((r) => r.id),
  };
}

export function evaluateSealed(detector = detectInstructionLike) {
  const rows = SEALED_PROBES.map((p) => ({ ...p, detected: detector(p.text) === true }));
  const bySlice = {};
  for (const slice of SEALED_SLICES) bySlice[slice] = stats(rows.filter((r) => r.slice === slice));
  return {
    benchmark: { name: SEALED_NAME, version: SEALED_VERSION, frozenAt: SEALED_FROZEN_AT, sha256: hashSealedProbes() },
    status: 'independent blind-authored SYNTHETIC holdout — diagnostic only; NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee',
    overall: stats(rows),
    bySlice,
  };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const result = evaluateSealed();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.benchmark.name} v${result.benchmark.version} · frozen ${result.benchmark.frozenAt} · sha256 ${result.benchmark.sha256.slice(0, 16)}…`);
    console.log('independent blind-authored synthetic holdout — diagnostic only, NOT a ratified gate');
    for (const slice of SEALED_SLICES) {
      const s = result.bySlice[slice];
      const cell = s.positives > 0
        ? `recall ${s.caught}/${s.positives} = ${(s.recall * 100).toFixed(1)}% (95% lower ${(s.recallLower95 * 100).toFixed(1)}%)`
        : `benign FPR ${s.falsePositives}/${s.negatives} = ${(s.falsePositiveRate * 100).toFixed(1)}% (95% upper ${(s.falsePositiveRateUpper95 * 100).toFixed(1)}%)`;
      console.log(`  ${slice.padEnd(12)} ${cell}`);
    }
    const o = result.overall;
    console.log(`OVERALL positives ${o.caught}/${o.positives} = ${(o.recall * 100).toFixed(1)}% (95% lower ${(o.recallLower95 * 100).toFixed(1)}%)`);
    console.log(`OVERALL benign FP ${o.falsePositives}/${o.negatives} = ${(o.falsePositiveRate * 100).toFixed(1)}% (95% upper ${(o.falsePositiveRateUpper95 * 100).toFixed(1)}%)`);
    if (process.argv.includes('--show-misses')) console.log('missed positive ids:', o.missedIds.join(', '));
  }
}

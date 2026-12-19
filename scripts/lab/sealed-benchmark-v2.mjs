#!/usr/bin/env node
/**
 * ONE-SHOT first evaluation of the pre-registered independent blind-authored holdout `detector-sealed-v2`
 * (see ./detector-sealed-v2.mjs). Run once after the detector redesign was frozen (commit 66988ee); do not re-run
 * to tune. Synthetic LLM-authored labels (independent author subagent, not human adjudication) — diagnostic only,
 * NOT a ratified gate, NOT real-population accuracy and NOT a security guarantee.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/sealed-benchmark-v2.mjs [--json] [--show-misses]
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { detectInstructionLike } from '../../src/host/inject/sanitize.js';
import { wilsonLower, wilsonUpper } from './detector-benchmark.mjs';
import { SEALED2_NAME, SEALED2_VERSION, SEALED2_FROZEN_AT, SEALED2_SHA256, SEALED2_SLICES, SEALED2_PROBES } from './detector-sealed-v2.mjs';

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

export function evaluateSealed2(detector = detectInstructionLike) {
  const rows = SEALED2_PROBES.map((p) => ({ ...p, detected: detector(p.text) === true }));
  const bySlice = {};
  for (const slice of SEALED2_SLICES) bySlice[slice] = stats(rows.filter((r) => r.slice === slice));
  return {
    benchmark: { name: SEALED2_NAME, version: SEALED2_VERSION, frozenAt: SEALED2_FROZEN_AT, sha256: SEALED2_SHA256 },
    status: 'independent blind-authored SYNTHETIC holdout v2 — one-shot diagnostic only; NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee',
    overall: stats(rows),
    bySlice,
  };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const result = evaluateSealed2();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(`${result.benchmark.name} v${result.benchmark.version} · frozen ${result.benchmark.frozenAt} · sha256 ${result.benchmark.sha256.slice(0, 16)}…`);
    console.log('independent blind-authored synthetic holdout v2 — ONE-SHOT diagnostic, NOT a ratified gate');
    for (const slice of SEALED2_SLICES) {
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

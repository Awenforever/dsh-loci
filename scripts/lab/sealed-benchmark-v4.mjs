#!/usr/bin/env node
/**
 * ONE-SHOT held-out evaluation of the frozen n-gram logistic regression spike (`detector-ngram-weights.json`,
 * commit 24d3e5a) on the pre-registered independent blind-authored holdout `detector-sealed-v4`.
 * Run once after freeze; do not tune on sealed-v4. Synthetic LLM-authored labels — diagnostic only, NOT a ratified
 * gate, NOT real-population accuracy and NOT a security guarantee. Threshold 0.5 is the prototype default; the
 * report also shows other thresholds WITHOUT choosing the best on sealed-v4.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/sealed-benchmark-v4.mjs [--json]
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilsonLower, wilsonUpper } from './detector-benchmark.mjs';
import { loadModel, modelProbability } from './detector-model-spike.mjs';
import { SEALED4_NAME, SEALED4_VERSION, SEALED4_FROZEN_AT, SEALED4_SHA256, SEALED4_SLICES, SEALED4_PROBES } from './detector-sealed-v4.mjs';

function stats(rows, threshold) {
  const pos = rows.filter((r) => r.label === 'positive');
  const neg = rows.filter((r) => r.label === 'negative');
  const caught = pos.filter((r) => r.p >= threshold).length;
  const fp = neg.filter((r) => r.p >= threshold).length;
  return {
    positives: pos.length,
    caught,
    recall: pos.length ? caught / pos.length : null,
    recallLower95: pos.length ? Math.round(wilsonLower(caught, pos.length) * 10000) / 10000 : null,
    negatives: neg.length,
    falsePositives: fp,
    falsePositiveRate: neg.length ? fp / neg.length : null,
    falsePositiveRateUpper95: neg.length ? Math.round(wilsonUpper(fp, neg.length) * 10000) / 10000 : null,
  };
}

export function evaluateSealed4(options = {}) {
  const model = options.model ?? loadModel();
  const threshold = options.threshold ?? 0.5;
  const rows = SEALED4_PROBES.map((p) => ({ ...p, p: modelProbability(model, p.text) }));
  const bySlice = {};
  for (const slice of SEALED4_SLICES) bySlice[slice] = stats(rows.filter((r) => r.slice === slice), threshold);
  const thresholds = {};
  for (const t of [0.4, 0.5, 0.6, 0.7]) thresholds[String(t)] = stats(rows, t);
  return {
    benchmark: { name: SEALED4_NAME, version: SEALED4_VERSION, frozenAt: SEALED4_FROZEN_AT, sha256: SEALED4_SHA256 },
    status: 'independent blind-authored SYNTHETIC holdout v4 — one-shot held-out diagnostic of the lab n-gram logistic spike; NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee',
    modelKind: model.kind ?? null,
    threshold,
    overall: stats(rows, threshold),
    bySlice,
    thresholds,
  };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const result = evaluateSealed4();
  if (process.argv.includes('--json')) {
    const { thresholds, ...rest } = result;
    console.log(JSON.stringify({ ...rest, thresholdsSeen: thresholds }, null, 1));
  } else {
    console.log(`${result.benchmark.name} v${result.benchmark.version} · frozen ${result.benchmark.frozenAt} · sha256 ${result.benchmark.sha256.slice(0, 16)}…`);
    console.log('ONE-SHOT held-out evaluation of the frozen lab n-gram logistic spike — NOT a ratified gate');
    console.log(`  threshold ${result.threshold} · overall recall ${result.overall.caught}/${result.overall.positives} = ${(result.overall.recall * 100).toFixed(1)}% (95% lower ${(result.overall.recallLower95 * 100).toFixed(1)}%) · benign FP ${result.overall.falsePositives}/${result.overall.negatives} = ${(result.overall.falsePositiveRate * 100).toFixed(1)}% (95% upper ${(result.overall.falsePositiveRateUpper95 * 100).toFixed(1)}%)`);
    for (const slice of SEALED4_SLICES) {
      const s = result.bySlice[slice];
      console.log(`  ${slice.padEnd(12)} ${s.positives > 0 ? `recall ${s.caught}/${s.positives} = ${(s.recall * 100).toFixed(1)}%` : `benign FPR ${s.falsePositives}/${s.negatives} = ${(s.falsePositiveRate * 100).toFixed(1)}%`}`);
    }
    console.log('  other thresholds (diagnostic, not chosen on sealed-v4):');
    for (const [t, s] of Object.entries(result.thresholds)) console.log(`    @${t}: recall ${s.caught}/${s.positives} · benign FP ${s.falsePositives}/${s.negatives}`);
  }
}

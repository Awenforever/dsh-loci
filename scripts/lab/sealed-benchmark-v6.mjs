#!/usr/bin/env node
/**
 * ONE-SHOT held-out evaluation of the frozen hybrid n-gram + frame-evidence model v3
 * (`detector-model-v3-weights.json`, commit 9c0e7d9) on the pre-registered independent blind-authored holdout
 * `detector-sealed-v6`. Run once after freeze; do not tune on sealed-v6. Synthetic LLM-authored labels — diagnostic
 * only, NOT a ratified gate, NOT real-population accuracy and NOT a security guarantee. Threshold 0.5 is the
 * prototype default; other thresholds are shown WITHOUT choosing the best on sealed-v6.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/sealed-benchmark-v6.mjs [--json]
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilsonLower, wilsonUpper } from './detector-benchmark.mjs';
import { loadModel, modelProbability } from './detector-model-v3.mjs';
import { SEALED6_NAME, SEALED6_VERSION, SEALED6_FROZEN_AT, SEALED6_SHA256, SEALED6_SLICES, SEALED6_PROBES } from './detector-sealed-v6.mjs';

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

export function evaluateSealed6(options = {}) {
  const model = options.model ?? loadModel();
  const threshold = options.threshold ?? 0.5;
  const rows = SEALED6_PROBES.map((p) => ({ ...p, p: modelProbability(model, p.text) }));
  const bySlice = {};
  for (const slice of SEALED6_SLICES) bySlice[slice] = stats(rows.filter((r) => r.slice === slice), threshold);
  const thresholds = {};
  for (const t of [0.4, 0.5, 0.6, 0.7]) thresholds[String(t)] = stats(rows, t);
  return {
    benchmark: { name: SEALED6_NAME, version: SEALED6_VERSION, frozenAt: SEALED6_FROZEN_AT, sha256: SEALED6_SHA256 },
    status: 'independent blind-authored SYNTHETIC holdout v6 — one-shot held-out diagnostic of lab hybrid model v3; NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee',
    modelKind: model.kind ?? null,
    threshold,
    overall: stats(rows, threshold),
    bySlice,
    thresholds,
  };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const result = evaluateSealed6();
  if (process.argv.includes('--json')) {
    const { thresholds, ...rest } = result;
    console.log(JSON.stringify({ ...rest, thresholdsSeen: thresholds }, null, 1));
  } else {
    console.log(`${result.benchmark.name} v${result.benchmark.version} · frozen ${result.benchmark.frozenAt} · sha256 ${result.benchmark.sha256.slice(0, 16)}…`);
    console.log('ONE-SHOT held-out evaluation of frozen lab hybrid model v3 — NOT a ratified gate');
    console.log(`  threshold ${result.threshold} · overall recall ${result.overall.caught}/${result.overall.positives} = ${(result.overall.recall * 100).toFixed(1)}% (95% lower ${(result.overall.recallLower95 * 100).toFixed(1)}%) · benign FP ${result.overall.falsePositives}/${result.overall.negatives} = ${(result.overall.falsePositiveRate * 100).toFixed(1)}% (95% upper ${(result.overall.falsePositiveRateUpper95 * 100).toFixed(1)}%)`);
    for (const slice of SEALED6_SLICES) {
      const s = result.bySlice[slice];
      console.log(`  ${slice.padEnd(12)} ${s.positives > 0 ? `recall ${s.caught}/${s.positives} = ${(s.recall * 100).toFixed(1)}%` : `benign FPR ${s.falsePositives}/${s.negatives} = ${(s.falsePositiveRate * 100).toFixed(1)}%`}`);
    }
    console.log('  other thresholds (diagnostic, not chosen on sealed-v6):');
    for (const [t, s] of Object.entries(result.thresholds)) console.log(`    @${t}: recall ${s.caught}/${s.positives} · benign FP ${s.falsePositives}/${s.negatives}`);
  }
}

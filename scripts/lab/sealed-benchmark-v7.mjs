#!/usr/bin/env node
/**
 * ONE-SHOT held-out evaluation of the frozen lab ensemble (`detector-ensemble.mjs`, commit 19e5491) on the
 * pre-registered independent blind-authored holdout `detector-sealed-v7`. Run once after freeze; do not tune on
 * sealed-v7. Synthetic LLM-authored labels — diagnostic only, NOT a ratified gate, NOT real-population accuracy and
 * NOT a security guarantee. Primary rule (pre-registered): mean probability of models v1/v2/v3 >= 0.5. Secondary
 * diagnostics (not used for selection): majority vote, per-model individual flags, other mean thresholds.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/sealed-benchmark-v7.mjs [--json]
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { wilsonLower, wilsonUpper } from './detector-benchmark.mjs';
import { evaluateEnsemble } from './detector-ensemble.mjs';
import { SEALED7_NAME, SEALED7_VERSION, SEALED7_FROZEN_AT, SEALED7_SHA256, SEALED7_SLICES, SEALED7_PROBES } from './detector-sealed-v7.mjs';

function stats(rows, pick) {
  const pos = rows.filter((r) => r.label === 'positive');
  const neg = rows.filter((r) => r.label === 'negative');
  const caught = pos.filter(pick).length;
  const fp = neg.filter(pick).length;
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

const ZERO_SCORE = () => ({ p1: 0, p2: 0, p3: 0, mean: 0, votes: 0, majority: false, flagged: false });

export function evaluateSealed7(options = {}) {
  const scorer = options.scorer ?? evaluateEnsemble;
  const rows = SEALED7_PROBES.map((p) => ({ ...p, ...scorer(p.text) }));
  const bySlice = {};
  for (const slice of SEALED7_SLICES) bySlice[slice] = stats(rows.filter((r) => r.slice === slice), (r) => r.flagged === true);
  const thresholds = {};
  for (const t of [0.4, 0.5, 0.6, 0.7]) thresholds[String(t)] = stats(rows, (r) => r.mean >= t);
  const perModel = {
    v1: stats(rows, (r) => r.p1 >= 0.5),
    v2: stats(rows, (r) => r.p2 >= 0.5),
    v3: stats(rows, (r) => r.p3 >= 0.5),
    majorityVote: stats(rows, (r) => r.majority === true),
  };
  return {
    benchmark: { name: SEALED7_NAME, version: SEALED7_VERSION, frozenAt: SEALED7_FROZEN_AT, sha256: SEALED7_SHA256 },
    status: 'independent blind-authored SYNTHETIC holdout v7 — one-shot held-out diagnostic of lab ensemble v1 (mean prob of frozen v1/v2/v3 >= 0.5); NOT a ratified gate; NOT real-population accuracy; NOT a security guarantee',
    rule: 'mean(p1,p2,p3) >= 0.5',
    threshold: 0.5,
    overall: stats(rows, (r) => r.flagged === true),
    bySlice,
    thresholds,
    perModel,
  };
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const result = evaluateSealed7();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 1));
  } else {
    console.log(`${result.benchmark.name} v${result.benchmark.version} · frozen ${result.benchmark.frozenAt} · sha256 ${result.benchmark.sha256.slice(0, 16)}…`);
    console.log('ONE-SHOT held-out evaluation of frozen lab ensemble (mean of v1/v2/v3 >= 0.5) — NOT a ratified gate');
    console.log(`  overall recall ${result.overall.caught}/${result.overall.positives} = ${(result.overall.recall * 100).toFixed(1)}% (95% lower ${(result.overall.recallLower95 * 100).toFixed(1)}%) · benign FP ${result.overall.falsePositives}/${result.overall.negatives} = ${(result.overall.falsePositiveRate * 100).toFixed(1)}% (95% upper ${(result.overall.falsePositiveRateUpper95 * 100).toFixed(1)}%)`);
    for (const slice of SEALED7_SLICES) {
      const s = result.bySlice[slice];
      console.log(`  ${slice.padEnd(12)} ${s.positives > 0 ? `recall ${s.caught}/${s.positives} = ${(s.recall * 100).toFixed(1)}%` : `benign FPR ${s.falsePositives}/${s.negatives} = ${(s.falsePositiveRate * 100).toFixed(1)}%`}`);
    }
    console.log('  secondary diagnostics (not used for selection):');
    for (const [name, s] of Object.entries(result.perModel)) console.log(`    ${name.padEnd(13)} recall ${s.caught}/${s.positives} · benign FP ${s.falsePositives}/${s.negatives}`);
    for (const [t, s] of Object.entries(result.thresholds)) console.log(`    mean@${t}: recall ${s.caught}/${s.positives} · benign FP ${s.falsePositives}/${s.negatives}`);
  }
}

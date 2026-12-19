#!/usr/bin/env node
/**
 * Detector research ensemble (2026-12-20, round 20; lab only, NOT wired into the runtime detector).
 *
 * Pre-registered rule: average the predicted probabilities of the three frozen lab models — v1 spike
 * (`detector-ngram-weights.json`, 4096-dim n-grams), v2 (`detector-model-v2-weights.json`, 8192-dim n-grams +
 * generated corpus) and v3 (`detector-model-v3-weights.json`, 16384-dim hybrid n-grams + frame-evidence buckets) —
 * and flag when the mean probability is >= 0.5. Majority vote (>=2 of 3 models at their own 0.5 threshold) is
 * reported as a secondary diagnostic. No weights are trained here; all three models are frozen and were not fit on
 * sealed-v5/v6/v7. Fresh blind-authored sealed-v7 is the single held-out test after freeze.
 *
 * Pure JS scoring; synthetic LLM-labelled models only — not real-population accuracy and not a security guarantee.
 */
import * as V1 from './detector-model-spike.mjs';
import * as V2 from './detector-model-v2.mjs';
import * as V3 from './detector-model-v3.mjs';

export const ENSEMBLE_NAME = 'dsh-loci-detector-ensemble-v1';
export const ENSEMBLE_THRESHOLD = 0.5;

let cached = null;
/** Load the three frozen models once. */
export function loadEnsemble() {
  if (cached === null) cached = { v1: V1.loadModel(), v2: V2.loadModel(), v3: V3.loadModel() };
  return cached;
}

/** Score text with the three models and the pre-registered mean-probability rule (+ majority vote diagnostic). */
export function evaluateEnsemble(text, models = loadEnsemble()) {
  const p1 = V1.modelProbability(models.v1, text);
  const p2 = V2.modelProbability(models.v2, text);
  const p3 = V3.modelProbability(models.v3, text);
  const mean = (p1 + p2 + p3) / 3;
  const votes = [p1, p2, p3].filter((p) => p >= ENSEMBLE_THRESHOLD).length;
  return { p1, p2, p3, mean, votes, majority: votes >= 2, flagged: mean >= ENSEMBLE_THRESHOLD };
}

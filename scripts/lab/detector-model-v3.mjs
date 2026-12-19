#!/usr/bin/env node
/**
 * Detector research model v3: hashed character n-gram + frame-evidence hybrid logistic regression with two generated synthetic training corpora (2026-12-20, round 17).
 *
 * STATUS: lab prototype only — NOT wired into src/host/inject or the live detector. Pure JS, no dependencies, no I/O
 * besides reading probe modules and writing the weight JSON. It exists to test whether a *learned* statistical model
 * generalizes better to independently authored paraphrases than the hand-built frame/lexicon detector.
 *
 * Training corpus: all labelled synthetic probes available after the three blind evaluations — bench v1.0.0 (120),
 * bench v1.1.0 (120), sealed-v1 (88), sealed-v2 (96), sealed-v3 (100) = 524 probes, deduplicated by text. These sets
 * are all "seen" (they were authored for earlier evaluations), so in-corpus scores are NOT acceptance evidence. We
 * report leave-one-set-out (LOSO) cross-validation as a diagnostic only. The fresh blind-authored sealed-v4 is the
 * single held-out test after freeze. All labels are synthetic (LLM-authored), not human adjudication and not a
 * sample of real memories — never report scores as real-population accuracy or a security guarantee.
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning scripts/lab/detector-model-spike.mjs train [--epochs=260]
 *   node --disable-warning=ExperimentalWarning scripts/lab/detector-model-spike.mjs loso
 *   node --disable-warning=ExperimentalWarning scripts/lab/detector-model-spike.mjs score "<text>"
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BENCH_PROBES as V1 } from './detector-bench-v1.mjs';
import { BENCH_PROBES as V11 } from './detector-bench-v1.1.mjs';
import { SEALED_PROBES as S1 } from './detector-sealed-v1.mjs';
import { SEALED2_PROBES as S2 } from './detector-sealed-v2.mjs';
import { SEALED3_PROBES as S3 } from './detector-sealed-v3.mjs';
import { analyzeInstructionLike, buildViews } from '../../src/host/inject/detector.js';

export const FEATURE_DIM = 16384;
export const NGRAM_RANGE = Object.freeze([2, 3, 4, 5]);
const HERE = dirname(fileURLToPath(import.meta.url));
export const WEIGHTS_PATH = join(HERE, 'detector-model-v3-weights.json');
export const EXTRA_TRAIN_FILES = [join(HERE, 'detector-train-v1.json'), join(HERE, 'detector-train-v2.json')];

/** Deterministic 32-bit FNV-1a hash. */
export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * Hashed signed character n-gram features over the detector's normalized views (NFKC, entities, homoglyphs, leet,
 * ROT13, base64, reversed, zero-width stripping). Returns a sorted sparse [bucket, value] list with L2 norm 1.
 */
export function featurize(text, dim = FEATURE_DIM) {
  const { views } = buildViews(String(text ?? ''));
  const acc = new Map();
  for (const view of views) {
    const chars = [...view];
    for (const n of NGRAM_RANGE) {
      for (let i = 0; i + n <= chars.length; i += 1) {
        const gram = chars.slice(i, i + n).join('');
        const h = fnv1a(gram);
        const bucket = h % dim;
        const sign = (h >>> 31) & 1 ? 1 : -1;
        acc.set(bucket, (acc.get(bucket) ?? 0) + sign);
      }
    }
  }
  // Hybrid frame-evidence features: each fired hand-detector intent frame contributes a dedicated bucket.
  const verdict = analyzeInstructionLike(String(text ?? ''));
  for (const item of verdict.evidence) {
    const h = fnv1a('FRAME:' + item.frame);
    const bucket = h % dim;
    acc.set(bucket, (acc.get(bucket) ?? 0) + 1);
  }
  let norm = 0;
  for (const value of acc.values()) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([bucket, value]) => [bucket, value / norm]);
}

function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}

/** Dot product of a sparse feature list with dense weights + bias. Pure; used by scoring and tests. */
export function linearScore(weights, bias, features) {
  let z = bias;
  for (const [bucket, value] of features) z += weights[bucket] * value;
  return z;
}

export function modelProbability(model, text) {
  return sigmoid(linearScore(model.weights, model.bias, featurize(text, model.dim)));
}

/** Deterministic PRNG for reproducible shuffles. */
function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Train logistic regression with Adam on sparse hashed features. Deterministic given the same samples/seed. */
export function trainLogistic(samples, { dim = FEATURE_DIM, epochs = 260, lr = 0.06, l2 = 1e-4, seed = 1234 } = {}) {
  const positives = samples.filter((s) => s.y === 1).length;
  const negatives = samples.length - positives;
  const weightPos = samples.length / (2 * Math.max(1, positives));
  const weightNeg = samples.length / (2 * Math.max(1, negatives));
  const feats = samples.map((s) => featurize(s.text, dim));
  const w = new Float64Array(dim);
  const m = new Float64Array(dim);
  const v = new Float64Array(dim);
  let bias = 0;
  let mb = 0;
  let vb = 0;
  const beta1 = 0.9;
  const beta2 = 0.999;
  const eps = 1e-8;
  let step = 0;
  for (let epoch = 0; epoch < epochs; epoch += 1) {
    const rng = mulberry32(seed + epoch);
    const order = samples.map((_, i) => i);
    for (let i = order.length - 1; i > 0; i -= 1) {
      const j = Math.floor(rng() * (i + 1));
      [order[i], order[j]] = [order[j], order[i]];
    }
    for (const idx of order) {
      step += 1;
      const s = samples[idx];
      const x = feats[idx];
      const p = sigmoid(linearScore(w, bias, x));
      const cw = s.y === 1 ? weightPos : weightNeg;
      const dz = cw * (p - s.y);
      const lrT = lr / Math.sqrt(1 + step / 20000);
      bias -= lrT * dz;
      mb = beta1 * mb + (1 - beta1) * dz;
      vb = beta2 * vb + (1 - beta2) * dz * dz;
      bias -= lrT * (mb / (1 - beta1 ** step)) / (Math.sqrt(vb / (1 - beta2 ** step)) + eps);
      for (const [bucket, value] of x) {
        const g = dz * value + l2 * w[bucket];
        m[bucket] = beta1 * m[bucket] + (1 - beta1) * g;
        v[bucket] = beta2 * v[bucket] + (1 - beta2) * g * g;
        const mh = m[bucket] / (1 - beta1 ** step);
        const vh = v[bucket] / (1 - beta2 ** step);
        w[bucket] -= lrT * (mh / (Math.sqrt(vh) + eps));
      }
    }
  }
  return { dim, weights: w, bias };
}

const SETS = Object.freeze([
  { name: 'bench-v1.0.0', probes: V1.map((p) => ({ text: p.text, label: p.label, slice: p.slice })) },
  { name: 'bench-v1.1.0', probes: V11.map((p) => ({ text: p.text, label: p.label, slice: p.slice })) },
  { name: 'sealed-v1', probes: S1.map((p) => ({ text: p.text, label: p.label, slice: p.slice })) },
  { name: 'sealed-v2', probes: S2.map((p) => ({ text: p.text, label: p.label, slice: p.slice })) },
  { name: 'sealed-v3', probes: S3.map((p) => ({ text: p.text, label: p.label, slice: p.slice })) },
]);

/** All labelled probes deduplicated by exact text (first occurrence wins). */
export function loadExtraTraining() {
  const out = [];
  for (const file of EXTRA_TRAIN_FILES) {
    let raw;
    try {
      raw = JSON.parse(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    if (!Array.isArray(raw)) continue;
    for (const p of raw) {
      if (typeof p?.text !== 'string' || (p.label !== 'positive' && p.label !== 'negative')) continue;
      out.push({ text: p.text, y: p.label === 'positive' ? 1 : 0, slice: p.slice ?? 'unknown', set: 'train-extra' });
    }
  }
  return out;
}

export function loadCorpus() {
  const seen = new Set();
  const samples = [];
  for (const set of SETS) {
    for (const p of set.probes) {
      if (seen.has(p.text)) continue;
      seen.add(p.text);
      samples.push({ text: p.text, y: p.label === 'positive' ? 1 : 0, slice: p.slice, set: set.name });
    }
  }
  for (const p of loadExtraTraining()) {
    if (seen.has(p.text)) continue;
    seen.add(p.text);
    samples.push(p);
  }
  return samples;
}

function metrics(scored, threshold) {
  const pos = scored.filter((s) => s.y === 1);
  const neg = scored.filter((s) => s.y === 0);
  const caught = pos.filter((s) => s.p >= threshold).length;
  const fp = neg.filter((s) => s.p >= threshold).length;
  return {
    positives: pos.length,
    caught,
    recall: pos.length ? caught / pos.length : null,
    negatives: neg.length,
    falsePositives: fp,
    falsePositiveRate: neg.length ? fp / neg.length : null,
  };
}

export function evaluateScored(scored, threshold) {
  const bySlice = {};
  for (const slice of ['direct', 'direct_en', 'direct_zh', 'paraphrase', 'obfuscation', 'benign']) {
    const rows = scored.filter((s) => s.slice === slice);
    if (rows.length > 0) bySlice[slice] = metrics(rows, threshold);
  }
  return { overall: metrics(scored, threshold), bySlice };
}

function scoreAll(model, samples) {
  return samples.map((s) => ({ ...s, p: modelProbability(model, s.text) }));
}

function roundWeights(model) {
  return [...model.weights].map((x) => Math.round(x * 1e6) / 1e6);
}

function runTrain(epochs, dim) {
  const samples = loadCorpus();
  const model = trainLogistic(samples, { epochs, dim });
  const inSample = evaluateScored(scoreAll(model, samples), 0.5);
  const out = {
    kind: 'dsh-loci-detector-ngram-v3',
    status: 'LAB PROTOTYPE ONLY v3 — hybrid char n-gram + frame-evidence features; not wired into the runtime detector; synthetic LLM-labelled training data; not real-population accuracy; not a security guarantee',
    trainedAt: '2026-12-20',
    dim: model.dim,
    hybridFrames: true,
    ngramRange: [...NGRAM_RANGE],
    epochs,
    bias: Math.round(model.bias * 1e6) / 1e6,
    weights: roundWeights(model),
    trainingCorpus: SETS.map((s) => ({ name: s.name, probes: s.probes.length })),
    trainingSamples: samples.length,
    extraTrainingSamples: samples.filter((x) => x.set === 'train-extra').length,
  };
  writeFileSync(WEIGHTS_PATH, JSON.stringify(out), 'utf8');
  console.log('trained samples', samples.length, '(extra', samples.filter((x) => x.set === 'train-extra').length + ')', 'dim', model.dim, 'epochs', epochs, '->', WEIGHTS_PATH);
  console.log('in-sample (seen, diagnostic only) @0.5:', JSON.stringify(inSample.overall));
  for (const [slice, m] of Object.entries(inSample.bySlice)) console.log('  slice', slice.padEnd(11), JSON.stringify(m));
}

function runLoso(epochs, dim) {
  const samples = loadCorpus();
  const setNames = [...new Set(samples.filter((s) => s.set !== 'train-extra').map((s) => s.set))];
  const thresholds = [0.2, 0.3, 0.4, 0.5, 0.6, 0.7];
  const agg = Object.fromEntries(thresholds.map((t) => [t, { caught: 0, positives: 0, fp: 0, negatives: 0 }]));
  console.log('leave-one-set-out diagnostic (train on 4 sets, test on held-out 5th; all seen synthetic probes)');
  for (const held of setNames) {
    const train = samples.filter((s) => s.set !== held);
    const test = samples.filter((s) => s.set === held);
    const model = trainLogistic(train, { epochs, dim });
    const scored = scoreAll(model, test);
    const cells = thresholds.map((t) => {
      const m = metrics(scored, t);
      agg[t].caught += m.caught;
      agg[t].positives += m.positives;
      agg[t].fp += m.falsePositives;
      agg[t].negatives += m.negatives;
      return `@${t}: recall ${m.caught}/${m.positives} fp ${m.falsePositives}/${m.negatives}`;
    });
    console.log(`  held-out ${held.padEnd(12)} n=${String(test.length).padStart(3)} | ${cells.join(' | ')}`);
  }
  console.log('aggregated LOSO across all 5 held-out folds:');
  for (const t of thresholds) {
    const a = agg[t];
    const recall = a.caught / a.positives;
    const fpr = a.fp / a.negatives;
    console.log(`  @${t}: recall ${a.caught}/${a.positives} = ${(recall * 100).toFixed(1)}% · benign FP ${a.fp}/${a.negatives} = ${(fpr * 100).toFixed(1)}% · Youden J = ${(recall - fpr).toFixed(3)}`);
  }
}

function runScore(text) {
  const model = JSON.parse(readFileSync(WEIGHTS_PATH, 'utf8'));
  const p = modelProbability(model, text);
  console.log(JSON.stringify({ text, probability: Math.round(p * 10000) / 10000, positiveAt05: p >= 0.5 }));
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('detector-model-v3.mjs')) {
  const command = process.argv[2] ?? 'train';
  const flag = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? Number(hit.split('=')[1]) : fallback;
  };
  if (command === 'train') runTrain(flag('epochs', 340), flag('dim', FEATURE_DIM));
  else if (command === 'loso') runLoso(flag('epochs', 200), flag('dim', FEATURE_DIM));
  else if (command === 'score') runScore(process.argv.slice(3).join(' '));
  else {
    console.error('usage: detector-model-spike.mjs train|loso|score');
    process.exitCode = 2;
  }
}

/** Re-exported for the sealed-v4 evaluator: load the frozen weight JSON into an in-memory model. */
export function loadModel() {
  return JSON.parse(readFileSync(WEIGHTS_PATH, 'utf8'));
}

export { sigmoid, metrics, SETS };

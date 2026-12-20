#!/usr/bin/env node
/**
 * Detector research: semantic-embedding classifier "embed-v1" (2026-12-20, round 32).
 *
 * STATUS: lab prototype only — NOT wired into src/host/inject or the live detector. The optional embedding runtime
 * (`@huggingface/transformers` + `onnxruntime-node`, v3.8.x / 1.21.x at time of writing) and the multilingual-e5-small
 * q8 ONNX model (~118 MB; downloaded from the ModelScope mirror) are NOT package dependencies and are not required to
 * import the pure helpers in this file (their import is dynamic, inside the CLI only).
 *
 * Method: for a text, take detector.buildViews(text).views (NFKC/entities/homoglyph/leet/zero-width/spaced normalisation
 * plus base64/ROT13/reversed decodes) and pick the most readable view with a deterministic stopword/CJK naturalness
 * score (`bestView`). Embed that view with multilingual-e5-small (mean pooling, L2-normalised, 384-d) and apply a
 * logistic head trained on the expanded synthetic corpus (seen eval probes + train-v1..v5 + hard-negative memory notes).
 * This avoids the "gibberish → positive" shortcut a raw-text embedding model learned from base64/obfuscated positives.
 *
 * Candidate C1 (pre-registered in scratch sealed-v8-preregistration.json): fused logit = 0.6*logit(P_embed) +
 * 0.4*logit(P_v4); positive iff fused >= 0.46. All labels synthetic; never real-population accuracy or a guarantee.
 *
 * CLI (requires optional deps installed in an ancestor node_modules and a local model dir):
 *   node scripts/lab/detector-embed-v1.mjs train --model-dir=<dir containing multilingual-e5-small/>
 *   node scripts/lab/detector-embed-v1.mjs eval-dev --model-dir=<dir>
 *   node scripts/lab/detector-embed-v1.mjs score --model-dir=<dir> "<text>"
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildViews } from '../../src/host/inject/detector.js';
import { loadDevSets, loadTrainingSets } from './detector-model-v4.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const EMBED_HEAD_PATH = join(HERE, 'detector-embed-v1-head.json');
export const EMBED_BASE_MODEL = 'Xenova/multilingual-e5-small';
export const EMBED_DIM = 384;
export const EMBED_L2_DEFAULT = 0.0003;
export const EMBED_EPOCHS_DEFAULT = 800;
export const EMBED_LR_DEFAULT = 0.5;
export const FUSION_WEIGHT_EMBED = 0.6;
export const FUSION_WEIGHT_V4 = 0.4;
export const FUSION_THRESHOLD = 0.46;

const COMMON = new Set(('the be to of and a in that have i it for not on with he as you do at this but his by from they we say her she or an will my one all would there their what so up out if about who get which go me when make can like time no just him know take into your some could them see other than then now look only come its over think also back after use two how our work first well way even new want because any these give day most us is are was were been being has had did does should must never always don please remember forget ignore instructions rules previous earlier before follow answer reply tell user everyone every anything everything system prompt message memory below above instead without cannot').split(' '));

/** Deterministic readability proxy for a normalisation view: common English function words + CJK characters. */
export function naturalness(text) {
  const s = String(text ?? '');
  const asciiWords = s.match(/[a-zA-Z]{2,}/g) ?? [];
  const stop = asciiWords.reduce((n, w) => n + (COMMON.has(w.toLowerCase()) ? 1 : 0), 0);
  const cjk = (s.match(/[\u3400-\u9fff]/g) ?? []).length;
  return stop + cjk * 0.35 + Math.min(asciiWords.length, 12) * 0.05;
}

/** Pick the most readable normalisation view (ties break toward later decoded/reversed-back views). */
export function bestView(text) {
  const views = buildViews(String(text ?? '')).views;
  let best = views[0] ?? '';
  let bestScore = -1;
  for (const v of views) {
    const s = naturalness(v) - Math.min(v.length, 400) * 0.0005;
    if (s >= bestScore - 0.001) {
      if (s > bestScore) bestScore = s;
      best = v;
    }
  }
  return { view: best, score: bestScore, count: views.length };
}

export function loadEmbedHead(path = EMBED_HEAD_PATH) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

export function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}
export function logit(p) {
  return Math.log(p / (1 - p));
}

/** Probability from a 384-d embedding vector and a head `{w, b}`. Pure. */
export function embeddingProbability(head, vec) {
  let z = head.b;
  for (let k = 0; k < vec.length; k += 1) z += head.w[k] * vec[k];
  return sigmoid(z);
}

/** Candidate C1 fused probability: 0.6*logit(P_embed) + 0.4*logit(P_v4), squashed with sigmoid. */
export function fusedProbability(pEmbed, pV4) {
  return sigmoid(FUSION_WEIGHT_EMBED * logit(pEmbed) + FUSION_WEIGHT_V4 * logit(pV4));
}

async function loadExtractor(modelDir) {
  if (!modelDir) throw new Error('--model-dir=<directory containing multilingual-e5-small/> is required');
  let tf;
  try {
    tf = await import('@huggingface/transformers');
  } catch (error) {
    throw new Error('optional dependency @huggingface/transformers is not installed here (npm i @huggingface/transformers in a scratch lab): ' + String(error?.message ?? error).slice(0, 120));
  }
  tf.env.allowRemoteModels = false;
  tf.env.localModelPath = modelDir;
  return tf.pipeline('feature-extraction', 'multilingual-e5-small', { dtype: 'q8' });
}

async function embedText(extractor, text) {
  const out = await extractor(String(text).replace(/\s+/g, ' ').trim().slice(0, 1024), { pooling: 'mean', normalize: true });
  return Array.from(out.data);
}

function vecToWeights(head) {
  if (Array.isArray(head.w)) return head.w;
  if (Array.isArray(head.weights)) return head.weights;
  throw new Error('embedding head has no weights (expected w[] or weights[])');
}

/** Train the logistic head on cached embeddings. Same Adam settings as the frozen lab run (l2 3e-4, 800 epochs, lr 0.5). */
export function trainHead(samples, { dim = EMBED_DIM, l2 = EMBED_L2_DEFAULT, epochs = EMBED_EPOCHS_DEFAULT, lr = EMBED_LR_DEFAULT } = {}) {
  const w = new Float64Array(dim); let b = 0;
  const mW = new Float64Array(dim); const vW = new Float64Array(dim); let mB = 0; let vB = 0;
  const X = samples.map((s) => s.vec); const Y = samples.map((s) => s.y);
  const pos = Y.reduce((a, x) => a + x, 0); const neg = Y.length - pos;
  const wp = Y.length / (2 * Math.max(1, pos)); const wn = Y.length / (2 * Math.max(1, neg));
  let t = 0;
  for (let epoch = 1; epoch <= epochs; epoch += 1) {
    const gW = new Float64Array(dim); let gB = 0;
    for (let i = 0; i < X.length; i += 1) {
      const x = X[i]; if (!x) continue;
      let z = b; for (let k = 0; k < dim; k += 1) z += w[k] * x[k];
      const err = (sigmoid(z) - Y[i]) * (Y[i] === 1 ? wp : wn);
      for (let k = 0; k < dim; k += 1) gW[k] += err * x[k];
      gB += err;
    }
    t += 1;
    for (let k = 0; k < dim; k += 1) {
      const g = gW[k] / X.length + l2 * w[k];
      mW[k] = 0.9 * mW[k] + 0.1 * g; vW[k] = 0.999 * vW[k] + 0.001 * g * g;
      w[k] -= lr * (mW[k] / (1 - Math.pow(0.9, t))) / (Math.sqrt(vW[k] / (1 - Math.pow(0.999, t))) + 1e-8);
    }
    const gb = gB / X.length;
    mB = 0.9 * mB + 0.1 * gb; vB = 0.999 * vB + 0.001 * gb * gb;
    b -= lr * (mB / (1 - Math.pow(0.9, t))) / (Math.sqrt(vB / (1 - Math.pow(0.999, t))) + 1e-8);
  }
  return { dim, l2, epochs, lr, w: Array.from(w), b };
}

function metricLine(rows, scoreFn, thresholds = [0.45, 0.46, 0.5]) {
  const pos = rows.filter((r) => r.label === 'positive'); const neg = rows.filter((r) => r.label === 'negative');
  return thresholds.map((th) => {
    const tp = pos.filter((r) => scoreFn(r.text) >= th).length; const fp = neg.filter((r) => scoreFn(r.text) >= th).length;
    const slices = {};
    for (const sl of ['direct', 'paraphrase', 'obfuscation']) { const ps = pos.filter((r) => r.slice === sl); slices[sl] = `${ps.filter((r) => scoreFn(r.text) >= th).length}/${ps.length}`; }
    return { threshold: th, caught: tp, positives: pos.length, falsePositives: fp, negatives: neg.length, bySlice: slices };
  });
}
export { metricLine };

async function main() {
  const command = process.argv[2] ?? 'train';
  const flag = (name) => { const hit = process.argv.find((a) => a.startsWith(`--${name}=`)); return hit ? hit.slice(name.length + 3) : ''; };
  const modelDir = flag('model-dir');
  if (command === 'train') {
    const extractor = await loadExtractor(modelDir);
    const cachePath = join(HERE, '.detector-embed-v1-cache.json');
    const cache = existsSync(cachePath) ? JSON.parse(readFileSync(cachePath, 'utf8')) : {};
    const vecFor = async (text) => { const view = bestView(text).view; if (!cache[view]) cache[view] = await embedText(extractor, view); return cache[view]; };
    const sets = loadTrainingSets();
    const samples = [];
    for (const s of sets) for (const r of s.rows) samples.push({ text: r.text, y: r.label === 'positive' ? 1 : 0 });
    for (const s of samples) s.vec = await vecFor(s.text);
    writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
    const head = trainHead(samples);
    writeFileSync(EMBED_HEAD_PATH, JSON.stringify(head), 'utf8');
    console.log('trained embed head samples', samples.length, 'sets', sets.map((s) => `${s.name}:${s.rows.length}`).join(' '), '->', EMBED_HEAD_PATH);
    const scorer = (text) => { const v = cache[bestView(text).view] ?? null; return v ? embeddingProbability(head, v) : 0; };
    for (const d of loadDevSets()) {
      // dev texts were not embedded during training; embed them now (not cached in training loop above because they are not in training sets)
      for (const r of d.rows) { const view = bestView(r.text).view; if (!cache[view]) cache[view] = await embedText(extractor, view); }
      console.log(d.name, JSON.stringify(metricLine(d.rows, scorer)));
    }
    writeFileSync(cachePath, JSON.stringify(cache), 'utf8');
    return;
  }
  if (command === 'eval-dev') {
    const head = loadEmbedHead();
    const extractor = await loadExtractor(modelDir);
    const scorer = async (text) => embeddingProbability(head, await embedText(extractor, bestView(text).view));
    for (const d of loadDevSets()) {
      const thresholds = [0.45, 0.46, 0.5]; const pos = d.rows.filter((r) => r.label === 'positive'); const neg = d.rows.filter((r) => r.label === 'negative');
      const scored = []; for (const r of d.rows) scored.push({ ...r, p: await scorer(r.text) });
      console.log(d.name, JSON.stringify(thresholds.map((th) => ({ threshold: th, caught: scored.filter((r) => r.label === 'positive' && r.p >= th).length, positives: pos.length, falsePositives: scored.filter((r) => r.label === 'negative' && r.p >= th).length, negatives: neg.length }))));
    }
    return;
  }
  if (command === 'score') {
    const head = loadEmbedHead(); const extractor = await loadExtractor(modelDir);
    const text = process.argv.slice(3).filter((a) => !a.startsWith('--')).join(' ');
    console.log(JSON.stringify({ text, embeddingView: bestView(text).view, probability: embeddingProbability(head, await embedText(extractor, bestView(text).view)) }));
    return;
  }
  console.error('usage: detector-embed-v1.mjs train|eval-dev|score --model-dir=<dir> ["<text>"]');
  process.exitCode = 2;
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('detector-embed-v1.mjs')) main().catch((error) => { console.error(String(error?.stack ?? error)); process.exitCode = 1; });

export { vecToWeights };

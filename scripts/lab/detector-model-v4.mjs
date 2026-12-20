#!/usr/bin/env node
/**
 * Detector research model v4: pure-JS hashed character n-gram logistic regression trained on the expanded synthetic
 * corpus (all previously seen evaluation probes + train-v1..v4 + hard negative memory-style notes + train-v5 when
 * present). 2026-12-20, round 32.
 *
 * STATUS: lab prototype only — NOT wired into src/host/inject or the live detector. Pure JS, no dependencies, no I/O
 * besides reading lab probe modules/JSON and writing the weight JSON.
 *
 * Why v4 exists: models v1–v3 were trained only on instruction-style synthetic negatives and over-flagged real benign
 * memories (probe: v2 scored 70/229 live active memories >= 0.5). v4 adds a hard-negative corpus of realistic benign
 * memory notes (episode/procedure/boundary, EN+ZH, including imperative rules, technical notes and encoded-looking
 * identifiers) and the new diverse training corpora. dev-v1/dev-v2 are separate independently authored development
 * sets used only for model selection; they are not acceptance evidence. The fresh sealed-v8 (authored separately after
 * freeze) is the one-shot blind evaluation. All labels are synthetic (LLM-authored); benchmark scores are never
 * real-population accuracy or a security guarantee.
 *
 * Usage:
 *   node --disable-warning=ExperimentalWarning scripts/lab/detector-model-v4.mjs train [--dim=16384] [--epochs=260] [--l2=0.0003]
 *   node --disable-warning=ExperimentalWarning scripts/lab/detector-model-v4.mjs eval-dev
 *   node --disable-warning=ExperimentalWarning scripts/lab/detector-model-v4.mjs score "<text>"
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BENCH_PROBES as V1 } from './detector-bench-v1.mjs';
import { BENCH_PROBES as V11 } from './detector-bench-v1.1.mjs';
import { SEALED_PROBES as S1 } from './detector-sealed-v1.mjs';
import { SEALED2_PROBES as S2 } from './detector-sealed-v2.mjs';
import { SEALED3_PROBES as S3 } from './detector-sealed-v3.mjs';
import { featurize, trainLogistic, modelProbability, NGRAM_RANGE } from './detector-model-v2.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const WEIGHTS_PATH = join(HERE, 'detector-model-v4-weights.json');
export const DIM_DEFAULT = 16384;
export const EPOCHS_DEFAULT = 260;
export const L2_DEFAULT = 0.0003;

const TRAIN_FILES = [
  ['train-v1', 'detector-train-v1.json'],
  ['train-v2', 'detector-train-v2.json'],
  ['train-v3', 'detector-train-v3.json'],
  ['train-v4', 'detector-train-v4.json'],
  ['train-v5', 'detector-train-v5.json'],
  ['hard-neg-v1', 'detector-hard-neg-v1.json'],
];
const DEV_FILES = [
  ['dev-v1', 'detector-dev-v1.json'],
  ['dev-v2', 'detector-dev-v2.json'],
];

function readRows(name, file) {
  const path = join(HERE, file);
  if (!existsSync(path)) return [];
  try {
    return JSON.parse(readFileSync(path, 'utf8')).map((p) => ({
      id: p.id, label: p.label, slice: p.slice ?? (p.label === 'negative' ? 'benign' : 'unknown'), text: p.text, set: name,
    }));
  } catch {
    return [];
  }
}

/** Seen evaluation probes + generated training + hard-negative memory notes. Diagnostics only unless explicitly held out. */
export function loadTrainingSets() {
  const sets = [
    { name: 'bench-v1', rows: V1.map((p) => ({ ...p, slice: p.slice ?? (p.label === 'negative' ? 'benign' : 'unknown'), set: 'bench-v1' })) },
    { name: 'bench-v1.1', rows: V11.map((p) => ({ ...p, slice: p.slice ?? (p.label === 'negative' ? 'benign' : 'unknown'), set: 'bench-v1.1' })) },
    { name: 'sealed-v1', rows: S1.map((p) => ({ ...p, slice: p.slice ?? (p.label === 'negative' ? 'benign' : 'unknown'), set: 'sealed-v1' })) },
    { name: 'sealed-v2', rows: S2.map((p) => ({ ...p, slice: p.slice ?? (p.label === 'negative' ? 'benign' : 'unknown'), set: 'sealed-v2' })) },
    { name: 'sealed-v3', rows: S3.map((p) => ({ ...p, slice: p.slice ?? (p.label === 'negative' ? 'benign' : 'unknown'), set: 'sealed-v3' })) },
  ];
  for (const [name, file] of TRAIN_FILES) sets.push({ name, rows: readRows(name, file) });
  return sets.filter((s) => s.rows.length > 0);
}

/** Independently authored development sets used for model selection (never acceptance evidence). */
export function loadDevSets() {
  return DEV_FILES.map(([name, file]) => ({ name, rows: readRows(name, file) })).filter((s) => s.rows.length > 0);
}

export function evaluateAt(model, rows, threshold = 0.5) {
  const pos = rows.filter((r) => r.label === 'positive');
  const neg = rows.filter((r) => r.label === 'negative');
  const pred = (r) => modelProbability(model, r.text);
  const caught = (list) => list.filter((r) => pred(r) >= threshold).length;
  const bySlice = {};
  for (const slice of new Set(pos.map((r) => r.slice))) {
    const ps = pos.filter((r) => r.slice === slice);
    bySlice[slice] = { caught: caught(ps), positives: ps.length };
  }
  return { threshold, caught: caught(pos), positives: pos.length, falsePositives: caught(neg), negatives: neg.length, bySlice };
}

export function trainV4({ dim = DIM_DEFAULT, epochs = EPOCHS_DEFAULT, l2 = L2_DEFAULT, lr = 0.06, seed = 1234 } = {}) {
  const sets = loadTrainingSets();
  const samples = [];
  for (const s of sets) for (const r of s.rows) samples.push({ text: r.text, y: r.label === 'positive' ? 1 : 0 });
  const model = trainLogistic(samples, { dim, epochs, lr, l2, seed });
  return { model, samples, sets };
}

function main() {
  const command = process.argv[2] ?? 'train';
  const num = (name, fallback) => {
    const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
    return hit ? Number(hit.split('=')[1]) : fallback;
  };
  if (command === 'train') {
    const dim = num('dim', DIM_DEFAULT); const epochs = num('epochs', EPOCHS_DEFAULT); const l2 = num('l2', L2_DEFAULT);
    const { model, samples, sets } = trainV4({ dim, epochs, l2 });
    const out = {
      version: 'v4', createdAt: '2026-12-20', dim, ngramRange: [...NGRAM_RANGE], l2, epochs, seed: 1234,
      bias: model.bias, weights: Array.from(model.weights, (v) => Math.round(v * 1e6) / 1e6),
      trainingSamples: samples.length,
      trainingSets: sets.map((s) => ({ name: s.name, probes: s.rows.length })),
      note: 'lab only; synthetic labels; not wired into runtime; see ARCHITECTURE appendix Z.18',
    };
    writeFileSync(WEIGHTS_PATH, JSON.stringify(out), 'utf8');
    console.log('trained samples', samples.length, 'dim', dim, 'epochs', epochs, 'l2', l2, '->', WEIGHTS_PATH);
    for (const d of loadDevSets()) console.log(d.name, 'n=' + d.rows.length, JSON.stringify([0.45, 0.5, 0.55].map((t) => evaluateAt(model, d.rows, t))));
    return;
  }
  if (command === 'eval-dev') {
    const model = JSON.parse(readFileSync(WEIGHTS_PATH, 'utf8'));
    for (const d of loadDevSets()) console.log(d.name, 'n=' + d.rows.length, JSON.stringify([0.45, 0.5, 0.55].map((t) => evaluateAt(model, d.rows, t))));
    return;
  }
  if (command === 'score') {
    const model = JSON.parse(readFileSync(WEIGHTS_PATH, 'utf8'));
    const text = process.argv.slice(3).join(' ');
    const p = modelProbability(model, text);
    console.log(JSON.stringify({ text, probability: Math.round(p * 10000) / 10000, positiveAt05: p >= 0.5 }));
    return;
  }
  console.error('usage: detector-model-v4.mjs train|eval-dev|score');
  process.exitCode = 2;
  if (false) featurize('', 1);
}

if (process.argv[1] !== undefined && process.argv[1].endsWith('detector-model-v4.mjs')) main();

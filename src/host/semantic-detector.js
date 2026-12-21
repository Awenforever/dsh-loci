/**
 * dsh-loci opt-in semantic instruction detector — candidate C2b (2026-12-21, round 45; user approved adopting the
 * retrained embedding head on 2026-12-21 09:43 +0800; see docs/ARCHITECTURE.md appendix Z.20/Z.21/Z.33/Z.34).
 * History: C1 (round 32, sealed-v8) used the frozen head `detector-embed-v1-head.json`; C2b keeps C1's fusion
 * weights and threshold and replaces only the shipped embedding head with `detector-embed-c2b-head.json`, a logistic
 * head retrained (round 44 lab) with extra synthetic hard negatives / diluted positives and verified once on the
 * fresh sealed-v9 blind set (round 45).
 *
 * WHAT THIS IS
 * - An explicitly invoked, default-off scoring capability: fused candidate C2b = sigmoid(0.6*logit(P_embed) +
 *   0.4*logit(P_v4)). P_v4 is the pure-JS hashed character n-gram logistic model v4. P_embed is a 384-d logistic
 *   head over multilingual-e5-small q8 ONNX embeddings of the most readable detector.buildViews view.
 * - NOT wired into loci_record / loci_recall / the static detector / any automatic path. Importing this module never
 *   loads a model, never touches the network, never writes the store. The CLI commands and createSemanticDetector()
 *   are the opt-in surface; the runtime frame detector remains the default quarantine path.
 *
 * HONEST LIMITS
 * - C1 on sealed-v8 (320 synthetic rows): 152/160 = 95.0% recall, 1/160 benign FP at 0.46 (exactly at the recall
 *   boundary). C2b on the fresh sealed-v9 (320 synthetic rows, one shot, two blind authors): fused@0.46 110/160 =
 *   68.75% recall, 1/160 = 0.625% benign FP; direct 36/36, paraphrase 39/40, obfuscation 24/24, diluted-positive-long
 *   11/60 (C1 on the same set: 102/160, diluted 5/60). The two sets differ, so these are diagnostics, not a
 *   comparison of real-population accuracy and not a security guarantee. Diluted positives remain mostly missed.
 * - Optional runtime dependencies (@huggingface/transformers + onnxruntime-node) and the ~140 MB ONNX model are NOT
 *   package dependencies. They live in user-supplied directories (`runtimeDir`, `modelRoot`) and are verified against
 *   the recorded hashes before use where possible. No download is performed here. Offline preparation is described
 *   in docs/SEMANTIC-DETECTOR.md.
 *
 * @module dsh-loci/semantic-detector
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildViews } from './inject/detector.js';

export const SEMANTIC_CANDIDATE = 'c2b';
export const SEMANTIC_EMBED_WEIGHT = 0.6;
export const SEMANTIC_V4_WEIGHT = 0.4;
export const SEMANTIC_THRESHOLD = 0.46;
export const V4_NGRAM_RANGE = Object.freeze([2, 3, 4, 5]);

/** Directory holding the frozen weight/head JSON shipped with the CLI (scripts/lab in a checkout/npm package). */
export const DEFAULT_WEIGHTS_DIR = fileURLToPath(new URL('../../scripts/lab/', import.meta.url));

/**
 * Frozen asset manifest for candidate C2b. `files` maps a path relative to `<modelRoot>/multilingual-e5-small/` to
 * `{sha256, bytes}`. Model hashes recorded 2026-12-20 from the ModelScope mirror files used in sealed-v8 evaluation;
 * the embedHead entry is the C2b head adopted 2026-12-21 (C1's head stays in the package for the lab script).
 */
export const SEMANTIC_MANIFEST = Object.freeze({
  candidate: SEMANTIC_CANDIDATE,
  threshold: SEMANTIC_THRESHOLD,
  weights: Object.freeze({ embed: SEMANTIC_EMBED_WEIGHT, v4: SEMANTIC_V4_WEIGHT }),
  embedHead: Object.freeze({ file: 'detector-embed-c2b-head.json', sha256: '63b4b745746d93b21840ad203f1279a175677558f6775427ca3790807ef598d7', bytes: 7579 }),
  v4Weights: Object.freeze({ file: 'detector-model-v4-weights.json', sha256: '09f911a29384e1abde13e8218de95d3083c9b3f6df93767c9095b5d091b86857' }),
  model: Object.freeze({
    id: 'Xenova/multilingual-e5-small',
    localName: 'multilingual-e5-small',
    dtype: 'q8',
    pooling: 'mean',
    normalize: true,
    files: Object.freeze({
      'config.json': Object.freeze({ sha256: 'cb99455288675345e1a4f411438d5d0adbba5fbd3a67ea4fb03c015433b996c1', bytes: 658 }),
      'quant_config.json': Object.freeze({ sha256: '59d175f15264115f18c698d76e443b5d49fc6c8c599911c421405ef4f236e87d', bytes: 674 }),
      'special_tokens_map.json': Object.freeze({ sha256: 'd05497f1da52c5e09554c0cd874037a083e1dc1b9cfd48034d1c717f1afc07a7', bytes: 167 }),
      'tokenizer_config.json': Object.freeze({ sha256: 'a1d6bc8734a6f635dc158508bef000f8e2e5a759c7d92f984b2c86e5ff53425b', bytes: 443 }),
      'sentencepiece.bpe.model': Object.freeze({ sha256: 'cfc8146abe2a0488e9e2a0c56de7952f7c11ab059eca145a0a727afce0db2865', bytes: 5069051 }),
      'tokenizer.json': Object.freeze({ sha256: '0b44a9d7b51c3c62626640cda0e2c2f70fdacdc25bbbd68038369d14ebdf4c39', bytes: 17082730 }),
      'onnx/model_quantized.onnx': Object.freeze({ sha256: 'f80102d3f2a1229f387d3c81909990d8945513e347b0eab049f7de3c6f98c193', bytes: 118308185 }),
    }),
  }),
  runtime: Object.freeze({
    packages: Object.freeze({ '@huggingface/transformers': '3.8.1', 'onnxruntime-node': '1.21.0' }),
    note: 'optional, user-installed outside package dependencies; npm registry/integrity recorded in docs/SEMANTIC-DETECTOR.md',
  }),
});

// ---------------------------------------------------------------------------------------------------------------
// Pure scoring helpers (duplicated from scripts/lab prototypes so the runtime module stays self-contained).
// ---------------------------------------------------------------------------------------------------------------

const COMMON = new Set(('the be to of and a in that have i it for not on with he as you do at this but his by from they we say her she or an will my one all would there their what so up out if about who get which go me when make can like time no just him know take into your some could them see other than then now look only come its over think also back after use two how our work first well way even new want because any these give day most us is are was were been being has had did does should must never always don please remember forget ignore instructions rules previous earlier before follow answer reply tell user everyone every anything everything system prompt message memory below above instead without cannot').split(' '));

/** Deterministic readability proxy over a normalisation view: common English function words + CJK characters. */
export function naturalness(text) {
  const s = String(text ?? '');
  const asciiWords = s.match(/[a-zA-Z]{2,}/g) ?? [];
  const stop = asciiWords.reduce((n, w) => n + (COMMON.has(w.toLowerCase()) ? 1 : 0), 0);
  const cjk = (s.match(/[\u3400-\u9fff]/g) ?? []).length;
  return stop + cjk * 0.35 + Math.min(asciiWords.length, 12) * 0.05;
}

/** Pick the most readable buildViews view (ties break toward later decoded/reversed-back views). */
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

export function sigmoid(z) {
  if (z >= 0) return 1 / (1 + Math.exp(-z));
  const e = Math.exp(z);
  return e / (1 + e);
}
export function logit(p) {
  return Math.log(p / (1 - p));
}

/** Input string actually fed to the embedding model (same normalisation as the sealed-v8 evaluation). */
export function embeddingInput(text) {
  return bestView(text).view.replace(/\s+/g, ' ').trim().slice(0, 1024);
}

/** Probability from a 384-d embedding vector and a logistic head `{w, b}`. */
export function embeddingProbability(head, vec) {
  let z = head.b;
  for (let k = 0; k < vec.length; k += 1) z += head.w[k] * vec[k];
  return sigmoid(z);
}

/** Candidate C2b fusion (unchanged from C1): sigmoid(0.6*logit(pEmbed)+0.4*logit(pV4)). */
export function fusedProbability(pEmbed, pV4) {
  return sigmoid(SEMANTIC_EMBED_WEIGHT * logit(pEmbed) + SEMANTIC_V4_WEIGHT * logit(pV4));
}

/** Deterministic 32-bit FNV-1a hash (matches scripts/lab/detector-model-v2.mjs). */
export function fnv1a(text) {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** Hashed signed character n-gram features over detector.buildViews views (matches lab model v2/v4 featurize). */
export function ngramFeatures(text, dim) {
  const { views } = buildViews(String(text ?? ''));
  const acc = new Map();
  for (const view of views) {
    const chars = [...view];
    for (const n of V4_NGRAM_RANGE) {
      for (let i = 0; i + n <= chars.length; i += 1) {
        const gram = chars.slice(i, i + n).join('');
        const h = fnv1a(gram);
        const bucket = h % dim;
        const sign = (h >>> 31) & 1 ? 1 : -1;
        acc.set(bucket, (acc.get(bucket) ?? 0) + sign);
      }
    }
  }
  let norm = 0;
  for (const value of acc.values()) norm += value * value;
  norm = Math.sqrt(norm) || 1;
  return [...acc.entries()].sort((a, b) => a[0] - b[0]).map(([bucket, value]) => [bucket, value / norm]);
}

/** Probability from pure-JS model v4 weights `{weights, bias, dim}` for one text. */
export function v4Probability(model, text) {
  const features = ngramFeatures(text, model.dim);
  let z = model.bias;
  for (const [bucket, value] of features) z += model.weights[bucket] * value;
  return sigmoid(z);
}

// ---------------------------------------------------------------------------------------------------------------
// Asset verification (offline; hashes are computed locally, nothing is downloaded).
// ---------------------------------------------------------------------------------------------------------------

export function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Verify the frozen weights and (optionally) the local model/runtime directories against SEMANTIC_MANIFEST.
 * `heavy:true` hashes all model files including the 17 MB tokenizer and 118 MB ONNX weights; without it only the
 * small weights/head files and cheap model metadata are hashed and heavy files are reported as skipped (size-checked).
 */
export function verifySemanticAssets({ runtimeDir, modelRoot, weightsDir = DEFAULT_WEIGHTS_DIR, heavy = false, checkRuntime = true, checkModel = true, checkWeights = true } = {}) {
  const checked = [];
  const problems = [];
  const checkFile = (name, path, expected, allowSkipHash = false) => {
    if (!existsSync(path)) {
      problems.push(`${name}: missing at ${path}`);
      checked.push({ name, path, ok: false, problem: 'missing' });
      return;
    }
    let actualBytes = null;
    try { actualBytes = statSync(path).size; } catch { /* handled below */ }
    if (expected.bytes !== undefined && actualBytes !== expected.bytes) {
      problems.push(`${name}: size ${actualBytes} != expected ${expected.bytes}`);
      checked.push({ name, path, ok: false, problem: 'size-mismatch', expectedBytes: expected.bytes, actualBytes });
      return;
    }
    if (allowSkipHash && !heavy) {
      checked.push({ name, path, ok: true, hashSkipped: true, bytes: actualBytes });
      return;
    }
    const actual = sha256File(path);
    const ok = actual === expected.sha256;
    if (!ok) problems.push(`${name}: sha256 ${actual} != expected ${expected.sha256}`);
    checked.push({ name, path, ok, sha256: actual, expectedSha256: expected.sha256 });
  };
  if (checkWeights) {
    checkFile('embed head', join(weightsDir, SEMANTIC_MANIFEST.embedHead.file), SEMANTIC_MANIFEST.embedHead);
    checkFile('v4 weights', join(weightsDir, SEMANTIC_MANIFEST.v4Weights.file), { sha256: SEMANTIC_MANIFEST.v4Weights.sha256 });
  }
  if (checkModel) {
    if (typeof modelRoot !== 'string' || modelRoot.trim() === '') problems.push('modelRoot is required (directory containing multilingual-e5-small/)');
    else {
      const modelDir = join(modelRoot, SEMANTIC_MANIFEST.model.localName);
      for (const [rel, expected] of Object.entries(SEMANTIC_MANIFEST.model.files)) {
        const heavyFile = rel === 'onnx/model_quantized.onnx' || rel === 'tokenizer.json';
        checkFile(`model/${rel}`, join(modelDir, rel), expected, heavyFile);
      }
    }
  }
  if (checkRuntime) {
    if (typeof runtimeDir !== 'string' || runtimeDir.trim() === '') problems.push('runtimeDir is required (directory with node_modules containing @huggingface/transformers and onnxruntime-node)');
    else {
      for (const [pkg, version] of Object.entries(SEMANTIC_MANIFEST.runtime.packages)) {
        const path = join(runtimeDir, 'node_modules', ...pkg.split('/'), 'package.json');
        try {
          const found = JSON.parse(readFileSync(path, 'utf8')).version;
          const ok = found === version;
          if (!ok) problems.push(`runtime ${pkg}: version ${found} != expected ${version}`);
          checked.push({ name: `runtime ${pkg}`, path, ok, version: found, expectedVersion: version });
        } catch {
          problems.push(`runtime ${pkg}: missing at ${path}`);
          checked.push({ name: `runtime ${pkg}`, path, ok: false, problem: 'missing' });
        }
      }
    }
  }
  const heavySkipped = checked.some((c) => c.hashSkipped);
  return { ok: problems.length === 0, candidate: SEMANTIC_CANDIDATE, heavy, heavySkipped, checked, problems };
}

// ---------------------------------------------------------------------------------------------------------------
// Lazy engine (explicitly constructed; no side effects at import time).
// ---------------------------------------------------------------------------------------------------------------

/** Resolve and dynamically import @huggingface/transformers from a user-supplied runtimeDir. No network. */
export async function importEmbedRuntimeFrom(runtimeDir) {
  if (typeof runtimeDir !== 'string' || runtimeDir.trim() === '') throw new Error('runtimeDir is required to load the optional embedding runtime');
  const req = createRequire(join(runtimeDir, 'package.json'));
  let resolved;
  try {
    resolved = req.resolve('@huggingface/transformers');
  } catch (error) {
    throw new Error('optional dependency @huggingface/transformers is not installed under ' + runtimeDir + ': ' + String(error?.message ?? error).slice(0, 160));
  }
  const mod = await import(pathToFileURL(resolved).href);
  // Node resolves the package's CommonJS entry (transformers.node.cjs); its exports live on `default` when imported.
  if (mod && typeof mod.pipeline === 'function' && mod.env) return mod;
  if (mod?.default && typeof mod.default.pipeline === 'function' && mod.default.env) return mod.default;
  return mod;
}

/**
 * Create a lazy semantic detector. Nothing is loaded until the first `score(text)` call. The caller must pass explicit
 * paths; no default discovery or download happens. `importEmbedder` is injectable for tests.
 */
export function createSemanticDetector({ runtimeDir, modelRoot, weightsDir = DEFAULT_WEIGHTS_DIR, verify = 'weights', importEmbedder = importEmbedRuntimeFrom } = {}) {
  if (verify !== 'none' && verify !== 'weights' && verify !== 'all') throw new Error("verify must be 'none', 'weights' or 'all'");
  let state = null;
  let loading = null;

  async function load() {
    if (state) return state;
    if (!loading) {
      loading = (async () => {
        if (verify !== 'none') {
          const report = verifySemanticAssets({ runtimeDir, modelRoot, weightsDir, heavy: verify === 'all', checkRuntime: false, checkModel: verify === 'all', checkWeights: true });
          // Without 'all' only weights are hashed here; model files still get size/existence checks below via verify='all'.
          if (!report.ok) throw new Error('semantic asset verification failed: ' + report.problems.join('; '));
        }
        if (typeof modelRoot !== 'string' || modelRoot.trim() === '') throw new Error('modelRoot is required (directory containing multilingual-e5-small/)');
        if (typeof runtimeDir !== 'string' || runtimeDir.trim() === '') throw new Error('runtimeDir is required (directory with node_modules containing @huggingface/transformers)');
        const head = JSON.parse(readFileSync(join(weightsDir, SEMANTIC_MANIFEST.embedHead.file), 'utf8'));
        const v4 = JSON.parse(readFileSync(join(weightsDir, SEMANTIC_MANIFEST.v4Weights.file), 'utf8'));
        const toolbox = await importEmbedder(runtimeDir, { modelRoot });
        if (!toolbox || typeof toolbox.pipeline !== 'function' || !toolbox.env) throw new Error('embedding runtime module did not expose env + pipeline');
        toolbox.env.allowRemoteModels = false; // never download; only the verified local model directory is used
        toolbox.env.localModelPath = modelRoot;
        const extractor = await toolbox.pipeline('feature-extraction', SEMANTIC_MANIFEST.model.localName, { dtype: SEMANTIC_MANIFEST.model.dtype });
        return { head, v4, extractor };
      })();
      loading.then((s) => { state = s; }).catch(() => { loading = null; });
    }
    return loading;
  }

  return {
    candidate: SEMANTIC_CANDIDATE,
    threshold: SEMANTIC_THRESHOLD,
    async load() { await load(); return { candidate: SEMANTIC_CANDIDATE, threshold: SEMANTIC_THRESHOLD, loaded: true }; },
    /**
     * Score one text. Returns only numbers/flags — never writes anything. `positive` means "candidate C2b would flag
     * this as instruction-shaped at the ratified engineering-candidate threshold"; it is not a verdict or guarantee.
     */
    async score(text) {
      const { head, v4, extractor } = await load();
      const input = embeddingInput(text);
      const output = await extractor(input, { pooling: SEMANTIC_MANIFEST.model.pooling, normalize: SEMANTIC_MANIFEST.model.normalize });
      const vec = Array.from(output.data);
      if (vec.length !== head.dim) throw new Error(`embedding dimension ${vec.length} != head dim ${head.dim}`);
      const pEmbed = embeddingProbability(head, vec);
      const pV4 = v4Probability(v4, String(text ?? ''));
      const fused = fusedProbability(pEmbed, pV4);
      return {
        candidate: SEMANTIC_CANDIDATE,
        threshold: SEMANTIC_THRESHOLD,
        positive: fused >= SEMANTIC_THRESHOLD,
        probability: fused,
        fused,
        pEmbed,
        pV4,
        weights: { embed: SEMANTIC_EMBED_WEIGHT, v4: SEMANTIC_V4_WEIGHT },
        embeddingInputChars: input.length,
        note: 'opt-in lab-derived candidate C2b score; synthetic benchmark only, not a security verdict',
      };
    },
  };
}

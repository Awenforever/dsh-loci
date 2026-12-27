/**
 * dsh-loci opt-in semantic search — read-only experimental capability (2026-12-20, E143; lab feasibility study).
 *
 * WHAT THIS IS
 * - An explicitly invoked search mode over the local memory store using the same optional local assets as the
 *   semantic detector (candidate C1): @huggingface/transformers + onnxruntime-node installed by the user in
 *   `runtimeDir`, and multilingual-e5-small q8 ONNX under `modelRoot`. It never downloads anything.
 * - `hybrid` mode fuses the existing lexical ranking (search.js, unchanged) with an embedding ranking by
 *   Reciprocal Rank Fusion (k = 20): rrf(id) = 1/(k + lexicalRank) + 1/(k + semanticRank). `semantic` mode ranks
 *   by cosine similarity of the query and document embeddings alone.
 * - NOT wired into loci_recall / loci_search / the host tools / injection / maintenance. Importing this module
 *   loads nothing; constructing a searcher loads nothing; only the first rank() call touches the runtime. Nothing
 *   is written to the store. Document embeddings live in process memory; optionally, when the caller passes an
 *   explicit `cacheFile`, they are also persisted to that one file (model/dtype-tagged, atomic replace, around
 *   1.5 MB for 229 memories) so repeated CLI runs skip ~0.2 s/memory of CPU inference. No cache file is written
 *   unless the caller names one.
 *
 * HONEST LIMITS (see docs/SEMANTIC-SEARCH.md; measurement record, not a guarantee)
 * - Development diagnostics on a 40-question synthetic set (229-memory scratch copy): pure semantic R@1 75.0% /
 *   R@5 87.5% / MRR 0.816 (pure-Chinese questions 16/16 at rank 1); RRF hybrid R@1 82.5% / R@5 97.5% / MRR 0.885
 *   versus lexical-only R@1 82.5% / R@5 90.0% / MRR 0.867. A fresh unseen question set is needed before treating
 *   those as confirmed. Documents are embedded with the e5 prefixes "query: " / "passage: " and truncated to
 *   1600 characters; a memory longer than that loses its tail for the embedding channel.
 * - Needs a user-supplied runtime (~tens of MB, native binaries) and model (~140.5 MB). Default product behaviour
 *   is unchanged: lexical retrieval only.
 *
 * @module dsh-loci/semantic-search
 */
import { createHash } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { importEmbedRuntimeFrom, verifySemanticAssets, SEMANTIC_MANIFEST } from './semantic-detector.js';

export const SEMANTIC_SEARCH_DEFAULTS = Object.freeze({ limit: 10, rrfK: 20, textChars: 1600, lexicalWindow: 50, batchSize: 8 });

/** Text sent to the embedding model for one memory: title + body, whitespace collapsed, bounded. */
export function searchDocumentText(row) {
  return `${row?.title ?? ''}\n${row?.body ?? ''}`.replace(/\s+/g, ' ').trim().slice(0, SEMANTIC_SEARCH_DEFAULTS.textChars);
}

/** Text sent to the embedding model for the query: whitespace collapsed, bounded. */
export function searchQueryText(query) {
  return String(query ?? '').replace(/\s+/g, ' ').trim().slice(0, SEMANTIC_SEARCH_DEFAULTS.textChars);
}

/** Cosine similarity; unit-normalised vectors make this a dot product (zero vectors score 0). */
export function cosineSimilarity(a, b) {
  if (!a || !b || a.length !== b.length) return 0;
  let dot = 0; let na = 0; let nb = 0;
  for (let i = 0; i < a.length; i += 1) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

/**
 * Reciprocal Rank Fusion of one lexical id list and one semantic id list. Deterministic: score desc, then id asc.
 * Only ids present in at least one list are returned. `k` softens the weight of top ranks.
 */
export function reciprocalRankFusion(lexicalIds, semanticIds, { k = SEMANTIC_SEARCH_DEFAULTS.rrfK, limit = SEMANTIC_SEARCH_DEFAULTS.limit } = {}) {
  const scores = new Map();
  const add = (ids) => {
    const used = new Set();
    for (const id of ids ?? []) {
      if (typeof id !== 'string' || used.has(id)) continue;
      used.add(id);
      const rank = used.size;
      scores.set(id, (scores.get(id) ?? 0) + 1 / (k + rank));
    }
  };
  add(lexicalIds);
  add(semanticIds);
  return [...scores.entries()]
    .map(([id, score]) => ({ id, score }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1))
    .slice(0, Math.max(1, limit));
}

/** Rank precomputed document vectors by cosine similarity to a query vector. Ties break by id ascending. */
export function rankByEmbedding(queryVec, documents) {
  return documents
    .map((doc) => ({ id: doc.id, score: cosineSimilarity(queryVec, doc.vec) }))
    .sort((a, b) => b.score - a.score || (a.id < b.id ? -1 : 1));
}

/** Stable cache key for one memory's document embedding (id + bounded text under the fixed model). */
export function documentCacheKey(id, text) {
  return createHash('sha256').update(`${id}\u0000${text}`, 'utf8').digest('hex');
}

export const EMBEDDING_CACHE_VERSION = 1;

/**
 * Lazy semantic searcher. `documents` are plain `{id, title, body}` rows; embeddings are cached in process, and
 * optionally persisted to the caller-supplied `cacheFile` (nothing is written without it). Constructor arguments
 * `importEmbedder` / `verifyAssets` are injectable for tests.
 */
export function createSemanticSearcher({ runtimeDir, modelRoot, verify = 'model', importEmbedder = importEmbedRuntimeFrom, verifyAssets = verifySemanticAssets, cacheFile } = {}) {
  if (verify !== 'none' && verify !== 'model' && verify !== 'all') throw new Error("verify must be 'none', 'model' or 'all'");
  let state = null;
  let loading = null;
  const cache = new Map();
  const persistCache = typeof cacheFile === 'string' && cacheFile.length > 0;
  if (persistCache) {
    // A missing, unreadable or foreign cache file is simply ignored: it is a speed-up, never a source of truth.
    try {
      const parsed = JSON.parse(readFileSync(cacheFile, 'utf8'));
      if (parsed && parsed.version === EMBEDDING_CACHE_VERSION && parsed.model === SEMANTIC_MANIFEST.model.localName && parsed.dtype === SEMANTIC_MANIFEST.model.dtype && parsed.textChars === SEMANTIC_SEARCH_DEFAULTS.textChars && parsed.entries && typeof parsed.entries === 'object') {
        // 8.6.164: a cache entry is trusted only when it carries a usable embedding: a 384-slot array of finite numbers
        // that is not the all-zero vector. Before, any array of length 384 was accepted. Observed on 8.6.163 with
        // probe-semantic-cache-read-r213.mjs (hand-written cache files with valid version/model/dtype/textChars
        // metadata, fake embedder, no model/network, throwaway mkdtemp dir; exit 0, stderr 0 bytes): entries filled with
        // strings gave cacheSizeAfterOpen 2, only one embed call (the query — the documents were never re-embedded) and
        // both documents scored NaN; entries filled with zeros or nulls gave cacheSizeAfterOpen 2, one embed call and
        // score 0 for both documents. Because nothing was missing, saveCache never ran, so the poisoned ranking
        // persisted across every run against that file. Invalid entries are now skipped at load, so their documents
        // count as missing, get freshly embedded and a successful save heals the file. A control file written by a real
        // run (two numeric vectors) still loads cacheSize 2, reuses both documents with one embed call and ranks m_cat
        // at score 1.0000.
        for (const [key, vec] of Object.entries(parsed.entries)) {
          if (!Array.isArray(vec) || vec.length !== 384) continue;
          if (!vec.every((value) => typeof value === 'number' && Number.isFinite(value))) continue;
          if (!vec.some((value) => value !== 0)) continue;
          cache.set(key, { vec });
        }
      }
    } catch { /* fresh cache */ }
  }
  function saveCache() {
    if (!persistCache) return;
    const entries = Object.fromEntries([...cache.entries()].map(([key, value]) => [key, value.vec]));
    const payload = JSON.stringify({ version: EMBEDDING_CACHE_VERSION, model: SEMANTIC_MANIFEST.model.localName, dtype: SEMANTIC_MANIFEST.model.dtype, textChars: SEMANTIC_SEARCH_DEFAULTS.textChars, entries });
    const tmp = `${cacheFile}.tmp-${process.pid}`;
    // 8.6.163: the cache is a speed-up, never a source of truth (see the read side above, which already ignores a
    // missing/unreadable/foreign file). The write side used to let writeFileSync/renameSync errors escape rank() AFTER
    // the query and documents had been embedded: observed on 8.6.162 with probe-semantic-cache-r212.mjs (fake embedder,
    // no model loaded, throwaway mkdtemp dir, exit 0, stderr 0 bytes, cleanup removed, no leftovers). A — cacheFile is an
    // existing directory holding a user file: rank() threw `EPERM: operation not permitted, rename '<dir>\cache-is-a-dir.tmp-<pid>'
    // -> '<dir>\cache-is-a-dir'` (rankReturned false, no results, although cacheSize was already 3 and both embed calls
    // had run) and left `cache-is-a-dir.tmp-<pid>` behind in the parent directory. B — cacheFile's parent directory is
    // missing: rank() threw `ENOENT: no such file or directory, open '<dir>\missing-parent\embeddings.json.tmp-<pid>'`
    // (rankReturned false; nothing created). C — control normal cache file: rank returned m_fish, three entries saved.
    // Now a failed cache write (missing parent, occupied cache path, read-only/full disk, rename refusal) is swallowed
    // after a best-effort removal of the temp file: the in-memory cache is kept and rank() still returns the ranked
    // results. Successful writes behave exactly as before (temp + atomic rename over the cache file).
    try {
      writeFileSync(tmp, payload, 'utf8');
      renameSync(tmp, cacheFile);
    } catch {
      try { rmSync(tmp, { force: true }); } catch { /* best effort: never let cache cleanup fail the search either */ }
    }
  }

  async function load() {
    if (state) return state;
    if (!loading) {
      loading = (async () => {
        if (typeof runtimeDir !== 'string' || runtimeDir.trim() === '') throw new Error('runtimeDir is required (directory with node_modules containing @huggingface/transformers)');
        if (typeof modelRoot !== 'string' || modelRoot.trim() === '') throw new Error('modelRoot is required (directory containing multilingual-e5-small/)');
        if (verify !== 'none') {
          const report = verifyAssets({ runtimeDir, modelRoot, heavy: verify === 'all', checkWeights: false });
          if (!report.ok) throw new Error('semantic asset verification failed: ' + report.problems.join('; '));
        }
        const toolbox = await importEmbedder(runtimeDir, { modelRoot });
        if (!toolbox || typeof toolbox.pipeline !== 'function' || !toolbox.env) throw new Error('embedding runtime module did not expose env + pipeline');
        toolbox.env.allowRemoteModels = false; // local verified files only; never download
        toolbox.env.localModelPath = modelRoot;
        const extractor = await toolbox.pipeline('feature-extraction', SEMANTIC_MANIFEST.model.localName, { dtype: SEMANTIC_MANIFEST.model.dtype });
        return { extractor };
      })();
      loading.then((s) => { state = s; }).catch(() => { loading = null; });
    }
    return loading;
  }

  /**
   * Embed several texts in padded batches (8 by default). One call per memory on CPU took ~50 s for 229 memories;
   * batching is what makes the CLI usable. Accepts a single string or an array from the pipeline (a fake embedder in
   * tests may implement either); returns one vector per input text in order.
   */
  async function embedMany(texts) {
    const { extractor } = await load();
    const callOpts = { pooling: SEMANTIC_MANIFEST.model.pooling, normalize: SEMANTIC_MANIFEST.model.normalize };
    const vectors = [];
    for (let i = 0; i < texts.length; i += SEMANTIC_SEARCH_DEFAULTS.batchSize) {
      const batch = texts.slice(i, i + SEMANTIC_SEARCH_DEFAULTS.batchSize);
      if (batch.length === 1) {
        const out = await extractor(batch[0], callOpts);
        const dims = Array.from(out.dims ?? []);
        if (dims.length === 2 && dims[0] !== 1) throw new Error('embedding pipeline returned an unexpected shape for one input: ' + JSON.stringify(dims));
        vectors.push(Array.from(out.data));
        continue;
      }
      const out = await extractor(batch, callOpts);
      const dims = Array.from(out.dims ?? []);
      const dim = dims.length === 2 ? dims[1] : 0;
      if (dims.length !== 2 || dims[0] !== batch.length || dim <= 0) throw new Error('embedding pipeline returned an unexpected batch shape: ' + JSON.stringify(dims));
      for (let j = 0; j < batch.length; j += 1) vectors.push(Array.from(out.data.slice(j * dim, (j + 1) * dim)));
    }
    return vectors;
  }

  return {
    mode: verify,
    async load() { await load(); return { loaded: true, model: SEMANTIC_MANIFEST.model.localName }; },
    /** Rank documents for one query. Returns `{queryEmbeddingChars, documents: [{id, score, rank}]}` (all docs, sorted). */
    async rank(query, documents, { limit = SEMANTIC_SEARCH_DEFAULTS.limit } = {}) {
      const qText = searchQueryText(query);
      const qVec = (await embedMany(['query: ' + qText]))[0];
      const docVecs = new Array(documents?.length ?? 0);
      const missing = [];
      for (const [index, row] of (documents ?? []).entries()) {
        const text = searchDocumentText(row);
        const key = documentCacheKey(row.id, text);
        const cached = cache.get(key);
        if (cached) docVecs[index] = { id: row.id, vec: cached.vec };
        else missing.push({ index, id: row.id, key, text });
      }
      if (missing.length > 0) {
        const fresh = await embedMany(missing.map((m) => 'passage: ' + m.text));
        for (const [i, m] of missing.entries()) {
          cache.set(m.key, { vec: fresh[i] });
          docVecs[m.index] = { id: m.id, vec: fresh[i] };
        }
        saveCache();
      }
      const ranked = rankByEmbedding(qVec, docVecs);
      return { queryEmbeddingChars: qText.length, dimensions: qVec.length, documents: ranked.map((d, i) => ({ id: d.id, score: d.score, rank: i + 1 })).slice(0, Math.max(1, limit)) };
    },
    /** Expose the cache size for tests/diagnostics only. */
    cacheSize() { return cache.size; },
  };
}

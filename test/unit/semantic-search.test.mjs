import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createSemanticSearcher, reciprocalRankFusion, rankByEmbedding, cosineSimilarity, searchDocumentText, searchQueryText, SEMANTIC_SEARCH_DEFAULTS,
} from '../../src/host/semantic-search.js';

/** Opt-in semantic search (experimental, read-only) — pure helpers and a fake embedder; no real model/runtime loaded. */
test('pure helpers: bounded text, cosine, cosine ranking with deterministic ties, RRF fusion', () => {
  assert.equal(searchDocumentText({ title: 'A  title', body: 'line1\n\nline2\tend' }), 'A title line1 line2 end');
  assert.equal(searchDocumentText({ title: 'x'.repeat(2000), body: '' }).length, SEMANTIC_SEARCH_DEFAULTS.textChars);
  assert.equal(searchQueryText('  a   b\n c '), 'a b c');
  assert.ok(Math.abs(cosineSimilarity([1, 0], [2, 0]) - 1) < 1e-12);
  assert.equal(cosineSimilarity([1, 0], [0, 1]), 0);
  assert.equal(cosineSimilarity([1, 0], [1, 0, 0]), 0);
  assert.equal(cosineSimilarity(null, [1]), 0);
  const ranked = rankByEmbedding([1, 0], [{ id: 'b', vec: [0.5, 0.5] }, { id: 'a', vec: [0.5, 0.5] }, { id: 'c', vec: [1, 0] }]);
  assert.deepEqual(ranked.map((r) => r.id), ['c', 'a', 'b'], 'score desc then id asc');
  assert.ok(ranked[0].score > ranked[1].score);
  // RRF: lexical a,b,c + semantic c,a,d with k=20 → a: 1/21+1/22; c: 1/23+1/21; b,d: 1/22 each (tie → id asc)
  const fused = reciprocalRankFusion(['a', 'b', 'c'], ['c', 'a', 'd'], { k: 20, limit: 10 });
  assert.deepEqual(fused.map((f) => f.id), ['a', 'c', 'b', 'd']);
  assert.ok(Math.abs(fused[0].score - (1 / 21 + 1 / 22)) < 1e-12);
  // duplicate ids inside one list are ignored after their first occurrence; limit applies
  assert.deepEqual(reciprocalRankFusion(['a', 'a', 'b'], ['a'], { k: 20, limit: 2 }).map((f) => f.id), ['a', 'b']);
  assert.equal(reciprocalRankFusion([], [], {}).length, 0);
  assert.equal(reciprocalRankFusion(null, undefined, {}).length, 0);
});

test('semantic search stays opt-in: not imported by runtime paths, no static embedding-runtime import, no fetch/spawn', () => {
  const source = readFileSync(new URL('../../src/host/semantic-search.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /from '@huggingface\/transformers'|from "onnxruntime/);
  assert.doesNotMatch(source, /child_process|fetch\(/);
  for (const f of ['src/host/index.js', 'src/host/inject/sanitize.js', 'src/host/inject/detector.js', 'src/host/store/store.js', 'src/host/store/search.js', 'src/host/tools/tools.js', 'src/host/commands.js']) {
    const text = readFileSync(new URL('../../' + f, import.meta.url), 'utf8');
    assert.equal(text.includes('semantic-search'), false, `${f} must not wire semantic-search into the default recall/search path`);
  }
  const cli = readFileSync(new URL('../../scripts/cli.mjs', import.meta.url), 'utf8');
  assert.match(cli, /case 'semantic-search'/);
  const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.equal(pkg.dependencies['@huggingface/transformers'], undefined);
});

function fakeEmbedder() {
  const calls = [];
  const toolbox = {
    env: {},
    pipeline: async (task, name, opts) => {
      calls.push({ kind: 'pipeline', task, name, opts, allowRemoteModels: toolbox.env.allowRemoteModels, localModelPath: toolbox.env.localModelPath });
      return async (input, callOpts) => {
        calls.push({ kind: 'embed', input, callOpts });
        const vector = (text) => { const s = String(text).toLowerCase(); const v = new Array(384).fill(0); [['cat', /\bcat/], ['dog', /\bdog/], ['bird', /bird/], ['fish', /fish/]].forEach(([, re], i) => { if (re.test(s)) v[i] = 1; }); return v; };
        if (Array.isArray(input)) {
          const vecs = input.map(vector); const dim = vecs[0].length; const flat = new Float32Array(input.length * dim);
          vecs.forEach((v, i) => flat.set(v, i * dim));
          return { dims: [input.length, dim], data: flat };
        }
        return { dims: [1, 384], data: Float32Array.from(vector(input)) };
      };
    },
  };
  return { toolbox, calls };
}

test('createSemanticSearcher is lazy, batches documents once, caches in process and ranks by cosine', async () => {
  const { toolbox, calls } = fakeEmbedder();
  let imported = 0;
  const searcher = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', importEmbedder: async (runtimeDir, opts) => { imported += 1; assert.equal(opts.modelRoot, 'M:/fake'); return toolbox; } });
  assert.equal(imported, 0, 'construction loads nothing');
  const docs = [
    { id: 'm_cat', title: 'cat guide', body: 'about cats and kittens' },
    { id: 'm_dog', title: 'dog guide', body: 'about dogs' },
    { id: 'm_mix', title: 'fish and bird care', body: 'aquarium and cage' },
    { id: 'm_none', title: 'unrelated note', body: 'nothing here' },
  ];
  const first = await searcher.rank('How do I care for my cat?', docs, { limit: 2 });
  assert.equal(imported, 1);
  assert.deepEqual(calls[0].opts, { dtype: 'q8' });
  assert.equal(calls[0].allowRemoteModels, false);
  assert.equal(calls[0].localModelPath, 'M:/fake');
  assert.equal(calls[0].name, 'multilingual-e5-small');
  const embedCalls = calls.filter((c) => c.kind === 'embed');
  assert.equal(embedCalls[0].input, 'query: How do I care for my cat?');
  assert.ok(Array.isArray(embedCalls[1].input) && embedCalls[1].input.length === 4, 'documents embedded in one batch');
  assert.ok(embedCalls[1].input.every((t) => t.startsWith('passage: ')));
  assert.deepEqual(embedCalls[0].callOpts, { pooling: 'mean', normalize: true });
  assert.equal(first.documents[0].id, 'm_cat');
  assert.equal(first.documents[0].rank, 1);
  assert.ok(first.documents[0].score > 0.99);
  assert.equal(first.documents.length, 2, 'limit applies to the returned list');
  assert.equal(searcher.cacheSize(), 4);
  // second query reuses cached document vectors: only one new embed call (the query)
  const before = calls.filter((c) => c.kind === 'embed').length;
  const second = await searcher.rank('fish and bird', docs, { limit: 4 });
  const after = calls.filter((c) => c.kind === 'embed').length;
  assert.equal(after - before, 1, 'only the query is embedded again');
  assert.equal(searcher.cacheSize(), 4);
  assert.ok(['m_mix'].includes(second.documents[0].id));
  assert.equal(second.documents[0].rank, 1);
  assert.equal(typeof second.documents[0].score, 'number');
});

test('optional cacheFile persists document embeddings: a second searcher embeds only the query; a corrupt file is ignored', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'loci-semsearch-cache-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cacheFile = join(dir, 'embeddings.json');
  const docs = [
    { id: 'm_cat', title: 'cat guide', body: 'about cats' },
    { id: 'm_dog', title: 'dog guide', body: 'about dogs' },
    { id: 'm_mix', title: 'fish and bird care', body: 'aquarium and cage' },
  ];
  // Nothing is written when no cacheFile is given.
  const noCache = fakeEmbedder();
  const plain = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', importEmbedder: async () => noCache.toolbox });
  await plain.rank('cat', docs);
  assert.equal(noCache.calls.filter((c) => c.kind === 'embed').length, 2, 'query + one document batch');
  // With an explicit cacheFile the document vectors are saved once and reused by a fresh searcher.
  const a = fakeEmbedder();
  const s1 = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', cacheFile, importEmbedder: async () => a.toolbox });
  await s1.rank('cat', docs);
  const saved = JSON.parse(readFileSync(cacheFile, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.model, 'multilingual-e5-small');
  assert.equal(saved.dtype, 'q8');
  assert.equal(saved.textChars, SEMANTIC_SEARCH_DEFAULTS.textChars);
  assert.equal(Object.keys(saved.entries).length, 3);
  const b = fakeEmbedder();
  const s2 = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', cacheFile, importEmbedder: async () => b.toolbox });
  assert.equal(s2.cacheSize(), 3, 'cache file is read at construction');
  const ranked = await s2.rank('dog', docs);
  assert.equal(b.calls.filter((c) => c.kind === 'embed').length, 1, 'only the query is embedded again');
  assert.equal(ranked.documents[0].id, 'm_dog');
  // A corrupt cache file is ignored and rebuilt, never treated as an error.
  writeFileSync(cacheFile, 'not json at all', 'utf8');
  const c = fakeEmbedder();
  const s3 = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', cacheFile, importEmbedder: async () => c.toolbox });
  assert.equal(s3.cacheSize(), 0);
  await s3.rank('cat', docs);
  assert.equal(c.calls.filter((x) => x.kind === 'embed').length, 2);
});

test('createSemanticSearcher fails clearly on missing directories or failed verification without touching the runtime', async () => {
  let imported = 0;
  const importEmbedder = async () => { imported += 1; return fakeEmbedder().toolbox; };
  const noModel = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: '', verify: 'none', importEmbedder });
  await assert.rejects(() => noModel.rank('x', []), /modelRoot is required/);
  assert.equal(imported, 0);
  const missingAssets = createSemanticSearcher({ runtimeDir: 'R:/absent-dir', modelRoot: 'M:/absent-dir', verify: 'model', importEmbedder });
  await assert.rejects(() => missingAssets.rank('x', [{ id: 'a', title: 't', body: 'b' }]), /semantic asset verification failed/);
  assert.equal(imported, 0, 'the runtime is never imported when verification fails');
  assert.throws(() => createSemanticSearcher({ runtimeDir: 'R:/x', modelRoot: 'M:/x', verify: 'bogus' }), /verify must be/);
});

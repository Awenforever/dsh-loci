import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { createSemanticSearcher, EMBEDDING_CACHE_VERSION, SEMANTIC_SEARCH_DEFAULTS } from '../../src/host/semantic-search.js';

/**
 * Round 212 (8.6.163) — the optional semantic-search embedding cache is a speed-up, never a source of truth: a cache
 * WRITE failure must not fail rank() or leave its temp file behind.
 *
 * Observed on the 8.6.162 source with probe-semantic-cache-r212.mjs (fake embedder, no model/runtime loaded, no network,
 * throwaway mkdtemp dir, exit 0, stderr 0 bytes, cleanup removed, no leftovers):
 *   A  cacheFile is an existing directory holding a user file → rank() threw `EPERM: operation not permitted, rename
 *      '<dir>\cache-is-a-dir.tmp-<pid>' -> '<dir>\cache-is-a-dir'`; rankReturned false, yet cacheSize was already 3 and
 *      both embed calls had run; `cache-is-a-dir.tmp-<pid>` was left behind in the parent directory; the user file
 *      survived ("keep me").
 *   B  cacheFile's parent directory is missing → rank() threw `ENOENT: no such file or directory, open
 *      '<dir>\missing-parent\embeddings.json.tmp-<pid>'`; rankReturned false; nothing created.
 *   C  control normal cache file → rank returned m_fish, three entries saved; the listing still showed A's leftover.
 * Fix (src/host/semantic-search.js saveCache only): wrap writeFileSync(tmp)+renameSync(tmp, cacheFile) in try/catch;
 * on any failure best-effort rmSync(tmp,{force:true}) and keep the in-memory cache, so rank() returns its ranked
 * results. Successful writes still use temp + rename atomically.
 */
function fakeEmbedder() {
  const calls = [];
  const toolbox = {
    env: {},
    pipeline: async () => async (input) => {
      calls.push(input);
      const vecs = (Array.isArray(input) ? input : [input]).map((text) => {
        const s = String(text).toLowerCase();
        const v = new Array(384).fill(0);
        [['cat', /\bcat/], ['dog', /\bdog/], ['fish', /fish/]].forEach(([, re], i) => { if (re.test(s)) v[i] = 1; });
        return v;
      });
      const dim = vecs[0].length;
      const flat = new Float32Array(vecs.length * dim);
      vecs.forEach((v, i) => flat.set(v, i * dim));
      return { dims: [vecs.length, dim], data: flat };
    },
  };
  return { toolbox, calls };
}
const docs = [
  { id: 'm_cat', title: 'cat guide', body: 'about cats' },
  { id: 'm_dog', title: 'dog guide', body: 'about dogs' },
  { id: 'm_fish', title: 'fish care', body: 'aquarium and fish' },
];
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loci-semsearch-best-effort-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function searcherFor(cacheFile) {
  const fake = fakeEmbedder();
  return { searcher: createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', cacheFile, importEmbedder: async () => fake.toolbox }), fake };
}

test('an occupied cache path (existing directory) no longer fails rank(), leaves the user file alone and removes the temp file', async (t) => {
  const dir = tempDir(t);
  const cacheDir = join(dir, 'cache-is-a-dir');
  mkdirSync(cacheDir);
  writeFileSync(join(cacheDir, 'user-sentinel.txt'), 'keep me', 'utf8');
  const { searcher, fake } = searcherFor(cacheDir);
  const ranked = await searcher.rank('cat', docs);
  assert.equal(ranked.documents[0].id, 'm_cat');
  assert.equal(ranked.documents.length, 3);
  assert.equal(searcher.cacheSize(), 3, 'in-memory vectors are kept');
  assert.equal(fake.calls.length, 2, 'query + one document batch were embedded once');
  assert.equal(readFileSync(join(cacheDir, 'user-sentinel.txt'), 'utf8'), 'keep me', 'the directory at the cache path is untouched');
  assert.deepEqual(readdirSync(dir).filter((name) => name.includes('.tmp-')), [], 'no temp cache file is left behind');
  // The in-process cache still serves the next query: no new document batch.
  const second = await searcher.rank('fish', docs, { limit: 1 });
  assert.equal(second.documents[0].id, 'm_fish');
  assert.equal(fake.calls.length, 3, 'only the second query was embedded');
});

test('a missing cache parent directory no longer fails rank() and creates nothing', async (t) => {
  const dir = tempDir(t);
  const cacheFile = join(dir, 'missing-parent', 'embeddings.json');
  const { searcher, fake } = searcherFor(cacheFile);
  const ranked = await searcher.rank('dog', docs);
  assert.equal(ranked.documents[0].id, 'm_dog');
  assert.equal(ranked.documents.length, 3);
  assert.equal(searcher.cacheSize(), 3);
  assert.equal(fake.calls.length, 2);
  assert.deepEqual(readdirSync(dir), [], 'neither the missing parent nor a temp file was created');
});

test('control: a writable cache file still persists atomically and is reused by a fresh searcher', async (t) => {
  const dir = tempDir(t);
  const cacheFile = join(dir, 'embeddings.json');
  const { searcher, fake } = searcherFor(cacheFile);
  const ranked = await searcher.rank('fish', docs);
  assert.equal(ranked.documents[0].id, 'm_fish');
  assert.equal(fake.calls.length, 2);
  const saved = JSON.parse(readFileSync(cacheFile, 'utf8'));
  assert.equal(saved.version, EMBEDDING_CACHE_VERSION);
  assert.equal(saved.model, 'multilingual-e5-small');
  assert.equal(saved.dtype, 'q8');
  assert.equal(saved.textChars, SEMANTIC_SEARCH_DEFAULTS.textChars);
  assert.equal(Object.keys(saved.entries).length, 3);
  assert.deepEqual(readdirSync(dir), ['embeddings.json'], 'temp file was renamed away, not left behind');
  const fresh = searcherFor(cacheFile);
  assert.equal(fresh.searcher.cacheSize(), 3, 'a fresh searcher reads the persisted entries');
  const again = await fresh.searcher.rank('cat', docs, { limit: 1 });
  assert.equal(again.documents[0].id, 'm_cat');
  assert.equal(fresh.fake.calls.length, 1, 'only the query is embedded; document vectors come from the cache file');
});

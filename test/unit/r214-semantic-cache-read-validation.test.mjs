import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createSemanticSearcher, documentCacheKey, searchDocumentText, SEMANTIC_SEARCH_DEFAULTS, EMBEDDING_CACHE_VERSION,
} from '../../src/host/semantic-search.js';

/**
 * Round 213 (8.6.164) — the semantic-search cache READER validates each stored embedding, not just its length.
 *
 * Observed on the 8.6.163 source with probe-semantic-cache-read-r213.mjs (cache files written by hand with valid
 * version/model/dtype/textChars metadata; fake in-process embedder, no model/runtime loaded, no network; throwaway
 * mkdtemp dir, exit 0, stderr 0 bytes, cleanup removed, leftovers 0):
 *   strings     entries = Array(384).fill('x'/'y') → cacheSizeAfterOpen 2, embedCalls 1 (only the query; neither
 *               document re-embedded), documents scored "NaN" and "NaN".
 *   zero-vectors entries = Array(384).fill(0)       → cacheSizeAfterOpen 2, embedCalls 1, both documents score 0.
 *   null-values entries = Array(384).fill(null)     → cacheSizeAfterOpen 2, embedCalls 1, both documents score 0.
 *   control     a file written by a real run → cacheSizeAfterOpen 2, embedCalls 1, top m_cat, topScore 1.0000,
 *               savedEntries 2.
 * Because every document had a (bogus) cache entry, `missing` was empty and saveCache never ran: the bad file stayed
 * and poisoned every later ranking. Fix (src/host/semantic-search.js, load loop only): accept an entry only when it is
 * an array of length 384 whose every element is a finite number and which is not all zeros. Invalid entries are
 * skipped at load, so those documents are re-embedded and a successful save rewrites a healthy cache file.
 */
function fakeEmbedder() {
  const calls = [];
  const toolbox = {
    env: {},
    pipeline: async () => async (input) => {
      calls.push(input);
      const vecs = (Array.isArray(input) ? input : [input]).map((text) => {
        const v = new Array(384).fill(0);
        v[/\bcat/i.test(String(text)) ? 0 : 1] = 1;
        return v;
      });
      const dim = 384;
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
];
const keyCat = documentCacheKey('m_cat', searchDocumentText(docs[0]));
const keyDog = documentCacheKey('m_dog', searchDocumentText(docs[1]));
const meta = { version: EMBEDDING_CACHE_VERSION, model: 'multilingual-e5-small', dtype: 'q8', textChars: SEMANTIC_SEARCH_DEFAULTS.textChars };
const vecAt = (index) => { const v = new Array(384).fill(0); v[index] = 1; return v; };
function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loci-semsearch-read-validation-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function open(dir, cacheFile) {
  const fake = fakeEmbedder();
  const searcher = createSemanticSearcher({ runtimeDir: 'R:/fake', modelRoot: 'M:/fake', verify: 'none', cacheFile, importEmbedder: async () => fake.toolbox });
  return { searcher, fake };
}
const assertUsableCache = (file) => {
  const saved = JSON.parse(readFileSync(file, 'utf8'));
  assert.equal(saved.version, EMBEDDING_CACHE_VERSION);
  assert.equal(Object.keys(saved.entries).length, 2);
  for (const vec of Object.values(saved.entries)) {
    assert.equal(Array.isArray(vec), true);
    assert.equal(vec.length, 384);
    assert.equal(vec.every((value) => typeof value === 'number' && Number.isFinite(value)), true);
    assert.equal(vec.some((value) => value !== 0), true);
  }
};

test('non-numeric, all-zero and null-filled cached vectors are ignored at load; rank() re-embeds and heals the file', async (t) => {
  const dir = tempDir(t);
  for (const [name, bad] of [['strings', 'x'], ['zero', 0], ['null', null]]) {
    const file = join(dir, `${name}.json`);
    writeFileSync(file, JSON.stringify({ ...meta, entries: { [keyCat]: Array(384).fill(bad), [keyDog]: Array(384).fill(bad) } }), 'utf8');
    const { searcher, fake } = open(dir, file);
    assert.equal(searcher.cacheSize(), 0, `${name}: no invalid vector is loaded`);
    const ranked = await searcher.rank('cat', docs);
    assert.equal(fake.calls.length, 2, `${name}: query + one document batch are embedded again`);
    assert.equal(ranked.documents[0].id, 'm_cat');
    assert.ok(Number.isFinite(ranked.documents[0].score) && ranked.documents[0].score > 0.99, `${name}: finite score for the cat document`);
    assert.ok(Number.isFinite(ranked.documents[1].score), `${name}: finite score for the dog document`);
    assert.equal(searcher.cacheSize(), 2);
    assertUsableCache(file);
  }
});

test('a mixed cache keeps its valid entries and recomputes only the invalid ones', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'mixed.json');
  writeFileSync(file, JSON.stringify({ ...meta, entries: { [keyCat]: vecAt(0), [keyDog]: Array(384).fill('y') } }), 'utf8');
  const { searcher, fake } = open(dir, file);
  assert.equal(searcher.cacheSize(), 1, 'the valid cat vector is kept, the string-filled dog vector is skipped');
  const ranked = await searcher.rank('cat', docs);
  assert.equal(fake.calls.length, 2, 'only the query and the missing dog document are embedded');
  assert.equal(ranked.documents[0].id, 'm_cat');
  assert.ok(Math.abs(ranked.documents[0].score - 1) < 1e-12);
  assert.ok(Number.isFinite(ranked.documents[1].score));
  assert.equal(searcher.cacheSize(), 2);
  assertUsableCache(file);
});

test('control: a healthy persisted cache is still reused and ranks normally', async (t) => {
  const dir = tempDir(t);
  const file = join(dir, 'healthy.json');
  const first = open(dir, file);
  const r1 = await first.searcher.rank('cat', docs);
  assert.equal(first.fake.calls.length, 2);
  assert.equal(r1.documents[0].id, 'm_cat');
  assertUsableCache(file);
  const second = open(dir, file);
  assert.equal(second.searcher.cacheSize(), 2);
  const r2 = await second.searcher.rank('cat', docs);
  assert.equal(second.fake.calls.length, 1, 'only the query is embedded');
  assert.equal(r2.documents[0].id, 'm_cat');
  assert.ok(Math.abs(r2.documents[0].score - 1) < 1e-12);
});

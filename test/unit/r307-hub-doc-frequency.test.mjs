import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 307 (8.6.252) — hub / near-duplicate document frequency counts current head entries, not memory rows.
 *
 * hubPredicate() and #findSimilar() divided token_stat.df by the number of memory_head rows. token_stat.df was
 * maintained per memory row: #insertRevision added one for every new revision, and reindex/#recomputeTokenStats
 * counted every revision. One entry edited 20 times therefore made its rare title word a "hub". Observed before the
 * fix (temporary Store probe): 19 filler entries plus one entry titled "zebracorn pipeline" (body "r307 zebracorn
 * pipeline body anchor", heads 20, memRows 20): df(zebracorn) 1, hub(zebracorn) false, hub(r307) true. After 20
 * wording updates of that same entry (heads 20, memRows 40): df(zebracorn) 21, df(pipeline) 21, hub(zebracorn) true,
 * hub(pipeline) true. Writing a new entry with title "pipeline zebracorn" and the same body as the current head
 * returned {created:true, deduplicated:false, possibleDuplicates:[], warnings:[]} — #findSimilar saw every title token
 * as a hub and gave up before looking for candidates, so the near-duplicate warning was suppressed. reindex() left
 * df(zebracorn) at 22 with 21 heads (it counted all 41 memory rows).
 *
 * Fix (comment notes 8.6.252 / round 307; only src/host/store/store.js changed): hubPredicate() and #findSimilar()
 * measure document frequency with COUNT(*) over memory_fts joined to memory and memory_head (the current head row per
 * entry) with `memory_fts MATCH ?`; hubPredicate caches the boolean per token for the predicate's lifetime. The
 * denominator is still the memory_head count. No schema, threshold or storage-format change.
 */
const FIELDS = (fields) => ({
  ...fields,
  class: 'episode',
  trustSource: 'tool',
  status: 'active',
  evidence: { quote: 'probe r307' },
});

function seed(store, fields, extraTokenEntries = 0) {
  for (let i = 0; i < 19 - extraTokenEntries; i += 1) {
    store.write({ ...FIELDS(fields), title: `r307 filler ${i} token${i}`, body: `r307 filler body ${i} fillerword${i}` });
  }
  for (let i = 0; i < extraTokenEntries; i += 1) {
    store.write({ ...FIELDS(fields), title: `r307 common term ${i} quokkaterm`, body: `r307 body with quokkaterm ${i}` });
  }
}

test('r307: a rare title word is not a hub after the only entry containing it has many revisions', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  seed(store, fields);
  const target = store.write({ ...FIELDS(fields), title: 'zebracorn pipeline', body: 'r307 zebracorn pipeline body anchor' }).entry;
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get().n), 20);
  assert.equal(store.hubPredicate()('zebracorn'), false, 'one entry out of 20 is not a hub');
  assert.equal(store.hubPredicate()('r307'), true, 'a word present in all 20 entries is a hub');
  for (let i = 0; i < 20; i += 1) {
    store.update(target.id, { body: `r307 zebracorn pipeline body anchor rev ${i + 1}`, change: 'wording', expectedRevision: i + 1 });
  }
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get().n), 20, 'still 20 entries');
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory').get().n), 40, 'the history has 40 rows');
  assert.equal(store.hubPredicate()('zebracorn'), false, '21 rows of one entry do not make its title word a hub');
  assert.equal(store.hubPredicate()('pipeline'), false);
  store.reindex();
  assert.equal(store.hubPredicate()('zebracorn'), false, 'reindex keeps the head-entry frequency, not the row count');
});

test('r307: the near-duplicate warning still fires after the shared entry has been revised many times', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  seed(store, fields);
  const target = store.write({ ...FIELDS(fields), title: 'zebracorn pipeline', body: 'r307 zebracorn pipeline body anchor' }).entry;
  for (let i = 0; i < 20; i += 1) {
    store.update(target.id, { body: `r307 zebracorn pipeline body anchor rev ${i + 1}`, change: 'wording', expectedRevision: i + 1 });
  }
  const duplicate = store.write({ ...FIELDS(fields), title: 'pipeline zebracorn', body: 'r307 zebracorn pipeline body anchor rev 20' });
  assert.equal(duplicate.created, true);
  assert.equal(duplicate.deduplicated, false);
  const hit = duplicate.possibleDuplicates.find((item) => item.id === target.id);
  assert.ok(hit !== undefined, 'the near-duplicate is reported again');
  assert.ok(hit.similarity >= 0.8, `expected similarity >= 0.8, got ${hit?.similarity}`);
  assert.ok(duplicate.warnings.some((line) => line.includes('similar memory already exists')), 'the warning is present');
});

test('r307: the hub ceiling still marks a term present in more than 15% of head entries', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  seed(store, fields, 3); // 19 entries: 16 without the term, 3 with quokkaterm
  store.write({ ...FIELDS(fields), title: 'r307 filler extra', body: 'r307 filler body extra' }); // 20 entries: 17 without, 3 with
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get().n), 20);
  assert.equal(store.hubPredicate()('quokkaterm'), false, '3/20 = 0.15 is not more than 15%');
  const plain = store.db.prepare("SELECT id FROM memory WHERE title LIKE 'r307 filler 0 %'").get();
  const plainHead = store.get(plain.id).entry;
  store.update(plainHead.id, { body: `${plainHead.body} quokkaterm`, change: 'wording', expectedRevision: 1 });
  assert.equal(Number(store.db.prepare('SELECT COUNT(*) AS n FROM memory_head').get().n), 20, 'same 20 entries after the edit');
  assert.equal(store.hubPredicate()('quokkaterm'), true, '4/20 = 0.20 is a hub');
});

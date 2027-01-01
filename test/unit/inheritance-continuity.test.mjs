import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Inheritance is a claim of continuity, and continuity has to be earned.
 *
 * Two failure modes bracket this file. Inherit too little and a rewrite silently costs the store a record: the
 * query that used to find it stops working and its history resets. Inherit too much and the store starts lying in a
 * helpful-looking way — the index entry for "the window is 30 minutes" points at an entry that now says 45.
 *
 * The caller declares which kind of change it is, because telling a clarification from a reversal is a judgement
 * about meaning and this layer does not make those.
 */

const write = (store, scopes, overrides) =>
  store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'user',
    ...overrides,
  }).entry;

const ftsOf = (store, ord) =>
  String(store.db.prepare('SELECT tokens FROM memory_fts WHERE rowid = ?').get(ord)?.tokens ?? '');

// ---------------------------------------------------------------- conditional inheritance

test('a wording change keeps the old title searchable', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, { title: 'proxy 端口是 3799', body: 'git 代理走 3799。' });

  store.update(first.id, {
    title: '稳定的代理入口是 3799',
    body: 'git 代理走 3799，由端口转发维持。',
    change: 'wording',
    revisionReason: 'clearer title',
  });

  const revised = store.get(first.id).entry;
  assert.ok(revised.aliases.length > 0, 'a wording change should carry the old title as an alias');
  const ord = store.db.prepare('SELECT ord FROM memory WHERE id = ? AND revision = 2').get(first.id).ord;
  assert.ok(ftsOf(store, ord).includes('代理'), 'the alias should be in the index, not only in the column');
});

test('a claim change does NOT keep the old title, because the old title is now wrong', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, { title: '回滚窗口 30 分钟', body: '超过 30 分钟必须人工决策。' });

  store.update(first.id, {
    title: '回滚窗口 45 分钟',
    body: '超过 45 分钟必须人工决策。',
    change: 'claim',
    revisionReason: 'the window changed',
  });

  const revised = store.get(first.id).entry;
  // This is the point: "回滚窗口 30 分钟" matching an entry that says 45 is not discoverability, it is a wrong
  // answer with a helpful shape.
  assert.deepEqual(revised.aliases, [], 'a changed claim must not inherit the wording of the claim it replaced');
  const ord = store.db.prepare('SELECT ord FROM memory WHERE id = ? AND revision = 2').get(first.id).ord;
  assert.ok(!ftsOf(store, ord).includes('30'), 'the stale number must not be searchable on the new revision');
});

test('a claim change lets the caller name the old terms that are still fair', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, { title: '回滚窗口 30 分钟', body: '超过 30 分钟必须人工决策。' });

  store.update(first.id, {
    title: '回滚窗口 45 分钟',
    body: '超过 45 分钟必须人工决策。',
    change: 'claim',
    // The topic is still called a rollback window; only the number moved. Naming the survivors is a decision the
    // caller is allowed to make, and it is the only way to keep that much discoverability without inheriting it.
    aliases: ['回滚窗口'],
  });

  const revised = store.get(first.id).entry;
  assert.deepEqual(revised.aliases, ['回滚窗口']);
});

test('a claim change does not inherit evidence it no longer supports', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, {
    title: '回滚窗口 30 分钟',
    body: '超过 30 分钟必须人工决策。',
    evidence: { quote: '回滚超过 30 分钟必须人工审批' },
  });

  store.update(first.id, { body: '超过 45 分钟必须人工决策。', change: 'claim' });

  const revised = store.get(first.id).entry;
  // The old quote proves the old words. Hanging it on the new sentence would attach someone else's proof to a
  // claim they never made.
  assert.equal(revised.evidence.quote, undefined, 'old support must not follow a changed claim');
});

test('a claim change makes the knowledge new, so its age restarts', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, { title: '回滚窗口 30 分钟', body: '超过 30 分钟必须人工决策。' });
  const bornBefore = store.get(first.id).entry.muBorn;

  write(store, scopes, { title: '无关事项', body: '这条只是为了推进时钟。' });
  const clockAfter = store.muNow();
  assert.ok(clockAfter > bornBefore, 'the clock should have moved');

  store.update(first.id, { body: '超过 45 分钟必须人工决策。', change: 'claim' });

  const revised = store.get(first.id).entry;
  // A corrected fact is current knowledge, not ancient knowledge. Keeping the original birth reading would make the
  // store treat a fresh correction as stale and let it drift toward the forgotten end immediately.
  // 8.6.245 (round 300): a substantive claim supersedes the old claim and advances μ by ln2 (the documented
  // supersede term); the new claim is born at that post-advance reading.
  assert.equal(revised.muBorn, clockAfter + Math.LN2, 'a changed claim is new knowledge and starts at the post-supersede clock');
});

test('the change kind is recorded, so a reader can tell what happened', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, { title: '回滚窗口 30 分钟', body: '超过 30 分钟必须人工决策。' });
  store.update(first.id, { body: '超过 45 分钟必须人工决策。', change: 'reversal', revisionReason: 'it was 45 all along' });

  const revised = store.get(first.id).entry;
  assert.equal(revised.lineage.change, 'reversal');
  assert.equal(revised.lineage.reason, 'it was 45 all along');
});

test('an unstated change is treated as the harmless kind', (t) => {
  const { store, scopes } = openTestStore(t);
  const first = write(store, scopes, { title: 'proxy 端口是 3799', body: 'git 代理走 3799。' });
  store.update(first.id, { title: '稳定的代理入口是 3799', body: 'git 代理走 3799。' });

  const revised = store.get(first.id).entry;
  // Callers that predate this field must keep working. Defaulting to the destructive branch would silently strip
  // discoverability from every existing editing path.
  assert.equal(revised.lineage.change, 'wording');
  assert.ok(revised.aliases.length > 0);
});

// ---------------------------------------------------------------- composite inheritance

const writePair = (store, scopes) => {
  const a = write(store, scopes, {
    title: '回滚窗口 30 分钟',
    body: '超过 30 分钟必须人工决策。',
    evidence: { quote: '超过 30 分钟必须人工审批' },
  });
  const b = write(store, scopes, {
    title: '回滚时间三十分钟',
    body: '回滚超过 30 分钟要走人工评审。',
    evidence: { quote: '回滚超过 30 分钟要人工评审' },
  });
  return { a, b };
};

test('a merge keeps every parent title searchable', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = writePair(store, scopes);

  const result = store.merge({ targetId: a.id, sourceIds: [b.id], title: '回滚窗口 30 分钟（合并）', body: '超过 30 分钟必须人工决策。' });

  const merged = result.entry;
  const ord = store.db.prepare('SELECT ord FROM memory WHERE id = ? AND revision = ?').get(a.id, merged.revision).ord;
  const tokens = ftsOf(store, ord);
  // Both parents' wordings must survive: after a merge, two sets of words no longer appear in the text.
  assert.ok(tokens.includes('三十分钟') || tokens.includes('时间'), `the second parent's wording must stay searchable: ${tokens}`);
});

test('a merge records every parent, not just the survivor', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = writePair(store, scopes);

  const result = store.merge({ targetId: a.id, sourceIds: [b.id], body: '超过 30 分钟必须人工决策。' });

  const lineage = result.entry.lineage;
  assert.ok(Array.isArray(lineage.derivesFrom), 'a merge has several parents, so derivesFrom is a list');
  assert.equal(lineage.derivesFrom.length, 2);
  assert.equal(lineage.operation, 'merge');
  // Per-parent contributions make the aggregation auditable instead of mysterious.
  assert.equal(lineage.contributions.length, 2);
});

test('a merge preserves each parent evidence instead of keeping one', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = writePair(store, scopes);

  const result = store.merge({ targetId: a.id, sourceIds: [b.id], body: '超过 30 分钟必须人工决策。' });

  const evidence = result.entry.evidence;
  assert.ok(Array.isArray(evidence.derivedFrom), 'the merged evidence should carry its parents');
  assert.equal(evidence.derivedFrom.length, 2);
  const quotes = evidence.derivedFrom.map((row) => row.evidence.quote).filter(Boolean);
  assert.equal(quotes.length, 2, 'both supporting quotes must survive the merge');
});

test('a merge takes the weakest trust it carries', (t) => {
  const { store, scopes } = openTestStore(t);
  const verified = write(store, scopes, { title: '甲事实', body: '甲的内容。' });
  const candidate = store.write({
    ...workspaceFields(scopes),
    class: 'episode',
    trustSource: 'extracted',
    title: '乙事实',
    body: '乙的内容。',
  }).entry;
  assert.equal(store.get(candidate.id).entry.status, 'active', 'the second write should be unverified');

  // **No text change.** The previous version of this test passed a new body, which sends the merge through `update()`
  // and makes the result a candidate for an unrelated reason — so it would stay green even if the aggregation were
  // ignored entirely. It was: merging verified with candidate produced a *verified* entry, laundering an unverified
  // claim into a fact by folding it into something better established. The assertion below only holds if the computed
  // status is actually written.
  const result = store.merge({ targetId: verified.id, sourceIds: [candidate.id] });

  assert.equal(result.entry.status, 'active', 'the merged entry can be no more trusted than its weakest parent');
  const head = store.db.prepare('SELECT status FROM memory_head WHERE id = ?').get(verified.id);
  assert.equal(head.status, 'active', 'the head row the index reads must agree');
});

test('a merge is as old as its oldest parent, not as its survivor', (t) => {
  const { store, scopes } = openTestStore(t);
  const young = write(store, scopes, { title: '甲事实', body: '甲的内容。' });
  const old = write(store, scopes, { title: '乙事实', body: '乙的内容。' });
  store.db.prepare('UPDATE memory SET mu_born = 1.5 WHERE id = ?').run(old.id);
  store.db.prepare('UPDATE memory SET mu_born = 9.5 WHERE id = ?').run(young.id);

  // Merging the survivor (young, 9.5) with the older source must not make the combined knowledge look newer than the
  // experience behind it — that would let an old lesson skip the decay it had already earned.
  const result = store.merge({ targetId: young.id, sourceIds: [old.id] });

  assert.equal(result.entry.muBorn, 1.5, 'the birth reading is the earliest parent, not the survivor');
});

test('a merge refuses to destroy an alternative', (t) => {
  const { store, scopes } = openTestStore(t);
  const base = {
    ...workspaceFields(scopes),
    class: 'procedure',
    class: 'procedure',
    trustSource: 'user',
    goal: 'capture the running UI',
    outcomeKey: 'a png of the live window',
  };
  const first = store.write({
    ...base,
    title: 'screenshot via CDP',
    body: 'Drive the page over the debugging protocol.',
    steps: ['read the key', 'sign a cookie', 'capture'],
  }).entry;
  const second = store.write({
    ...base,
    title: 'screenshot via window capture',
    body: 'Capture the OS window directly.',
    steps: ['find the window handle', 'bitblt', 'save'],
  }).entry;

  assert.throws(
    () => store.merge({ targetId: first.id, sourceIds: [second.id], body: 'merged' }),
    /alternatives rather than duplicates/,
    'two procedures reaching the same outcome by different steps are a fallback for each other, not duplicates',
  );
});

test('a merge refuses to span scopes without an explicit target', (t) => {
  const { store, scopes } = openTestStore(t);
  const here = write(store, scopes, { title: '甲事实', body: '甲的内容。' });
  const elsewhere = store.write({
    class: 'episode',
    scope: 'global',
    scopeKey: 'global',
    scopeLabel: 'global',
    trustSource: 'user',
    title: '乙事实',
    body: '乙的内容。',
  }).entry;

  assert.throws(
    () => store.merge({ targetId: here.id, sourceIds: [elsewhere.id], body: 'merged' }),
    /span different scopes/,
    'widening a scope is a decision, not a default',
  );
});

test('a merge takes the latest exposure rather than the sum', (t) => {
  const { store, scopes } = openTestStore(t);
  const { a, b } = writePair(store, scopes);
  store.db.prepare('UPDATE memory_usage SET inject_count = 10 WHERE id = ?').run(a.id);
  store.db.prepare('UPDATE memory_usage SET inject_count = 2 WHERE id = ?').run(b.id);

  store.merge({ targetId: a.id, sourceIds: [b.id], body: '超过 30 分钟必须人工决策。' });

  const usage = store.db.prepare('SELECT inject_count FROM memory_usage WHERE id = ?').get(a.id);
  // Near-duplicates are returned together for the same queries, so summing would charge one occasion twice.
  assert.equal(Number(usage.inject_count), 10, 'exposure is the maximum, not the sum');
});

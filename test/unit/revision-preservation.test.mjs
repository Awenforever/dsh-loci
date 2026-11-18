import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * What a revision must NOT destroy.
 *
 * `loci_revise` is the only mutation entry point, and for a while a single `compress` erased the title, the evidence
 * quote, the tags and the birth session — because `update()` treated "the caller did not mention this field" as "the
 * caller wants it emptied". Measured before the fix:
 *
 *     before {"title":"原来的标题","quote":"用户原话证据","sourceSession":"session-born","tags":["tagA"]}
 *     after  {"title":"","quote":"","sourceSession":null,"tags":[]}
 *
 * Every test below failed to exist, which is why 400 green tests meant nothing here.
 */

function harness(t) {
  const opened = openTestStore(t);
  const defs = createTools({ store: opened.store, config: (key) => DEFAULTS[key], log: undefined });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-editor', header: { cwd: opened.home } } },
    signal: { aborted: false },
  };
  return { ...opened, call: (name, args) => byName.get(name).execute(args, exec) };
}

const seed = (store, scopes) =>
  store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: '原来的标题',
    body: '原来的正文。',
    evidence: { quote: '用户原话证据' },
    sourceSession: 'session-born',
    tags: ['tagA'],
    entities: ['项目甲'],
  }).entry;

test('a compress keeps everything it was not asked to change', async (t) => {
  const { store, scopes, call } = harness(t);
  const entry = seed(store, scopes);

  await call('loci_revise', {
    id: entry.id,
    action: 'compress',
    content: '压缩后的正文。',
    change: 'wording',
    reason: 'shorter',
  });

  const after = store.get(entry.id).entry;
  assert.equal(after.title, '原来的标题', 'the title must survive a body-only rewrite');
  assert.equal(after.evidence.quote, '用户原话证据', 'the support must survive a wording change');
  assert.deepEqual(after.tags, ['tagA']);
  // Provenance is unconditional: the memory was born in one conversation even if it was edited in another.
  assert.equal(after.sourceSession, 'session-born', 'an edit in another session must not rewrite where it came from');
});

test('a wording change inherits evidence, so the entry stays checkable', (t) => {
  const { store, scopes } = harness(t);
  const entry = seed(store, scopes);

  store.update(entry.id, { body: '换了个说法的正文。', change: 'wording' });

  const after = store.get(entry.id).entry;
  assert.equal(after.evidence.quote, '用户原话证据', 'a wording change does not invalidate the support');
});

test('a claim change does not inherit evidence, because the old support proves the old words', (t) => {
  const { store, scopes } = harness(t);
  const entry = seed(store, scopes);

  store.update(entry.id, { body: '事实变了。', change: 'claim' });

  const after = store.get(entry.id).entry;
  assert.equal(after.evidence.quote, undefined, 'old support must not follow a changed claim');
});

test('a caller can still empty a field, but only by saying so', (t) => {
  const { store, scopes } = harness(t);
  const entry = seed(store, scopes);

  // Explicit empty array overrides the inherited value: "leave it" is the default, not the law.
  store.update(entry.id, { body: '正文。', tags: [] });

  assert.deepEqual(store.get(entry.id).entry.tags, []);
});

test('merging without new text still produces a new revision', (t) => {
  const { store, scopes } = harness(t);
  const target = seed(store, scopes);
  const source = store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: '第二条',
    body: '第二条的正文。',
  }).entry;

  const before = store.get(target.id).entry.revision;
  const merged = store.merge({ targetId: target.id, sourceIds: [source.id] });

  // A merge changes what the entry asserts, so it is a new revision. Editing the existing row in place would rewrite
  // history and break `revision` as the concurrency and audit anchor.
  assert.ok(
    merged.entry.revision > before,
    `a merge must advance the revision, saw ${before} -> ${merged.entry.revision}`,
  );
});

test('the merge keeps the previous revision readable', (t) => {
  const { store, scopes } = harness(t);
  const target = seed(store, scopes);
  const source = store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: '第二条',
    body: '第二条的正文。',
  }).entry;
  const original = store.get(target.id).entry;

  store.merge({ targetId: target.id, sourceIds: [source.id] });

  // The pre-merge state must remain reconstructable: that is what makes an audit trail an audit trail.
  const first = store.get(target.id, { revision: original.revision }).entry;
  assert.equal(first.title, original.title);
  assert.deepEqual(first.aliases, original.aliases ?? []);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore } from '../helpers.mjs';

/**
 * The silent session-title backfill.
 *
 * New writes carry the title snapshot, but everything recorded earlier has none. The Host can still answer for those session ids, so a
 * background pass asks it and fills in what is missing. Two rules matter more than the mechanism: it **only fills empty values** (a
 * rename must not rewrite what a memory said at the time), and it is quiet (a title is a nicety, never a startup failure).
 */

const episode = (fields, title) => ({
  ...fields,
  class: 'episode',
  trustSource: 'user',
  title,
  body: `${title} 的正文`,
  situation: 'a',
  attempt: 'b',
  outcome: 'c',
  next: 'd',
  evidence: `${title} 的正文`,
});

test('sessions missing a title are listed once each, oldest first', async (t) => {
  const p = openTestStore(t);
  const fields = { scope: 'workspace', scopeKey: p.scopes.workspace, scopeLabel: p.scopes.labels.workspace };

  p.store.write({ ...episode(fields, '无标题一'), sourceSession: 'session:a' });
  p.store.write({ ...episode(fields, '无标题二'), sourceSession: 'session:a' });
  p.store.write({ ...episode(fields, '有标题'), sourceSession: 'session:b', sourceSessionTitle: '已记录的标题' });

  const missing = p.store.sessionsMissingTitles(50);
  assert.deepEqual(missing, ['session:a'], 'one id per session, and only the ones without a title');
});

test('filling titles never overwrites one that is already stored', async (t) => {
  const p = openTestStore(t);
  const fields = { scope: 'workspace', scopeKey: p.scopes.workspace, scopeLabel: p.scopes.labels.workspace };

  const untitled = p.store.write({ ...episode(fields, '尚无标题'), sourceSession: 'session:a' });
  const titled = p.store.write({ ...episode(fields, '已有标题'), sourceSession: 'session:b', sourceSessionTitle: '旧标题' });

  const filled = p.store.fillSessionTitles([
    { sessionId: 'session:a', title: '补齐的标题' },
    { sessionId: 'session:b', title: '新标题' },
  ]);

  assert.equal(filled, 1, 'only the empty snapshot was written');
  assert.equal(p.store.get(untitled.entry.id).entry.sourceSessionTitle, '补齐的标题');
  assert.equal(p.store.get(titled.entry.id).entry.sourceSessionTitle, '旧标题', 'a stored title is a fact about that moment');
  assert.deepEqual(p.store.sessionsMissingTitles(50), [], 'nothing is left to ask about');
});

test('a second pass is a no-op, and nonsense input is refused rather than written', async (t) => {
  const p = openTestStore(t);
  const fields = { scope: 'workspace', scopeKey: p.scopes.workspace, scopeLabel: p.scopes.labels.workspace };
  p.store.write({ ...episode(fields, '一条'), sourceSession: 'session:a' });

  assert.equal(p.store.fillSessionTitles([{ sessionId: 'session:a', title: '   ' }]), 0, 'a blank title is not a title');
  assert.equal(p.store.fillSessionTitles([{ sessionId: 'session:a' }]), 0, 'a missing title is not a title');
  assert.equal(p.store.fillSessionTitles([]), 0);
  assert.equal(p.store.fillSessionTitles(undefined), 0);
  assert.equal(p.store.fillSessionTitles([{ sessionId: 'session:a', title: '真正的标题' }]), 1);
  assert.equal(p.store.fillSessionTitles([{ sessionId: 'session:a', title: '另一个' }]), 0, 'the second pass changes nothing');
});

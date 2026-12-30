import assert from 'node:assert/strict';
import { test } from 'node:test';
import { writeFeedback } from '../../src/host/tools/write-feedback.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Feedback rides on the write, because a model does not go looking for the health of its own memory.
 *
 * 8.6.189 (round 241): the note is a deterministic immediate fact, not a proxy: an entry written to a scope
 * this session does not read will not be injected here. The retired candidate review-queue note and the
 * three-never-injected-writes proxy were removed (the queue no longer exists, and fresh writes have never
 * been injected yet within the same turn).
 */

function seed(store, scopes, entry) {
  return store.write({ ...workspaceFields(scopes), status: 'active', trustSource: 'user', ...entry });
}

test('nothing is said when the written entry is in a scope the session reads', (t) => {
  const { store, scopes } = openTestStore(t);
  const written = seed(store, scopes, { class: 'episode', title: 'visible', body: '正文。' });
  assert.deepEqual(writeFeedback({ entry: written.entry, scopeKeys: [scopes.workspace] }), [], 'a healthy store produces no noise');
});

test('an entry in a scope outside the readable set is reported in one line', (t) => {
  const { store, scopes } = openTestStore(t);
  const written = store.write({
    scope: 'global',
    scopeKey: 'global:',
    scopeLabel: 'global',
    status: 'active',
    trustSource: 'user',
    class: 'episode',
    title: 'global rule',
    body: '正文。',
  });
  const notes = writeFeedback({ entry: written.entry, scopeKeys: [scopes.session, scopes.workspace, scopes.project] });
  assert.equal(notes.length, 1);
  assert.match(notes[0], /scope this session does not read/);
  assert.match(notes[0], /not be injected here/);
  assert.equal(notes[0].includes('\n'), false, 'one line only');
  const readable = writeFeedback({ entry: written.entry, scopeKeys: ['global:'] });
  assert.deepEqual(readable, [], 'a readable global scope produces no note');
});

test('malformed input is ignored, never a reason to fail a write', () => {
  assert.deepEqual(writeFeedback(), []);
  assert.deepEqual(writeFeedback({ entry: null, scopeKeys: ['w'] }), []);
  assert.deepEqual(writeFeedback({ entry: {}, scopeKeys: ['w'] }), []);
  assert.deepEqual(writeFeedback({ entry: { scopeKey: 'global:' }, scopeKeys: 'global:' }), []);
  assert.equal(writeFeedback({ entry: { scopeKey: 'global:' }, scopeKeys: ['', 7] }).length, 1, 'invalid keys are dropped; the entry is still reported as unread');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeExec, openTestStore } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';
import { DEFAULTS } from '../../src/host/config.js';

/**
 * The session title is read from the Host, not asked of the model.
 *
 * Every memory carries a `source_session_title` snapshot, and it was NULL on all 29 rows in the live store because the only source was an
 * optional tool argument the model rarely passed. The title is a property of the session, and the Host already knows it: the tool now
 * reads it by session and stores the snapshot. A session level in the tree can then say which conversation this is instead of showing a
 * topic it happens to hold.
 */

function toolsFor(store, deps = {}) {
  return Object.fromEntries(
    createTools({ store, config: (key) => DEFAULTS[key], log: undefined, hostVersion: 'x', ...deps }).map((tool) => [tool.name, tool]),
  );
}

const episode = (title) => ({
  class: 'episode',
  title,
  body: `${title} 的正文`,
  situation: 'a',
  attempt: 'b',
  outcome: 'c',
  next: 'd',
  evidence: `${title} 的正文`,
});

test('a write records the session title the Host knows, without being asked for it', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store, {
    sessionTitle: (session) => (session === undefined ? undefined : '排查代理端口'),
  });
  const context = fakeExec('session-titled', p.home);

  const written = await tools.loci_record.execute(episode('一条有会话名的记忆'), context);
  const stored = p.store.get(written.entry.id).entry;
  assert.equal(stored.sourceSessionTitle, '排查代理端口', 'the snapshot came from the Host, not from a tool argument');
});

test('an explicit title still wins, and a Host without the service is not an error', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store, { sessionTitle: () => '宿主给的标题' });
  const context = fakeExec('session-titled', p.home);

  const explicit = await tools.loci_record.execute({ ...episode('显式标题'), sessionTitle: '模型给的标题' }, context);
  assert.equal(p.store.get(explicit.entry.id).entry.sourceSessionTitle, '模型给的标题', 'a caller that knows better wins');

  const bare = toolsFor(p.store); // no sessionTitle collaborator at all
  const written = await bare.loci_record.execute(episode('没有标题服务'), context);
  assert.equal(p.store.get(written.entry.id).entry.sourceSessionTitle, null, 'absent service means no snapshot, not a failure');
});

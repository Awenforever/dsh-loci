import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeExec, openTestStore } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';
import { DEFAULTS } from '../../src/host/config.js';

/**
 * Titles are filled as a side effect of writing, not on a clock.
 *
 * The first version woke up on a timer; that is a cost paid whether or not anyone is recording anything, and a background pass is hard
 * to observe. A write is exactly the moment titles matter, so it pokes the drain — a bounded, fire-and-forget call that must never turn a
 * stored write into a failed one.
 */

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

const toolsFor = (store, deps = {}) =>
  Object.fromEntries(createTools({ store, config: (key) => DEFAULTS[key], log: undefined, hostVersion: 'x', ...deps }).map((tool) => [tool.name, tool]));

test('a stored write pokes the title drain exactly once', async (t) => {
  const p = openTestStore(t);
  let pokes = 0;
  const tools = toolsFor(p.store, { afterWrite: () => { pokes += 1; } });

  await tools.loci_record.execute(episode('一条新记忆'), fakeExec('session-poke', p.home));
  assert.equal(pokes, 1, 'the write reported the drain, which is what fills older sessions');
});

test('a drain that throws cannot fail a write that was already stored', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store, {
    afterWrite: () => {
      throw new Error('drain exploded');
    },
  });

  const written = await tools.loci_record.execute(episode('写入仍然成功'), fakeExec('session-poke', p.home));
  assert.ok(written.entry.id, 'the memory is stored');
  assert.equal(p.store.get(written.entry.id).entry.title, '写入仍然成功');
});

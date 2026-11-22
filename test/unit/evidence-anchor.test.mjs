import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';
import { DEFAULTS } from '../../src/host/config.js';

/**
 * The evidence anchor.
 *
 * §3.1 lists "经历的证据锚：toolCallSeq 指向具体的调用序号" as designed-but-not-implemented, and the gap audit calls the current
 * shape `{quote}` only. The host does hand every tool invocation an identity — `ToolExecutionInput.callId`, with an optional
 * `rootCallId` for nested runs — so a write can record *where* it was observed instead of asking the reader to trust a quote.
 */

function toolsFor(store) {
  return Object.fromEntries(
    createTools({ store, config: (k) => DEFAULTS[k], log: undefined, hostVersion: 'x' }).map((t) => [t.name, t]),
  );
}

const episode = {
  class: 'episode',
  title: '发布窗口固定在周四凌晨两点',
  body: '发布窗口固定在周四凌晨两点到四点',
  situation: '讨论上线时间',
  attempt: '查了日历',
  outcome: '定在周四',
  next: '提前拒绝周五发布',
  evidence: '发布窗口固定在周四凌晨两点到四点',
};

test('a write records the tool call that made it', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store);
  const context = fakeExec('session-test', p.home, { callId: 'call-abc123', rootCallId: 'call-root' });

  const written = await tools.loci_record.execute(episode, context);
  const stored = p.store.get(written.entry.id).entry;

  assert.equal(stored.evidence.quote, episode.evidence, 'the quote is still what a person reads');
  assert.equal(stored.evidence.callId, 'call-abc123', 'the call that produced the write is recorded');
  assert.equal(stored.evidence.rootCallId, 'call-root', 'the root of a nested run is recorded too');
});

test('a write outside a model step records no anchor rather than a fake one', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store);
  // No callId on the context: this is what a CLI or an internal call looks like.
  const context = fakeExec('session-test', p.home);

  const written = await tools.loci_record.execute(episode, context);
  const stored = p.store.get(written.entry.id).entry;

  assert.equal(stored.evidence.callId, undefined, 'no anchor is invented');
  assert.equal(stored.evidence.quote, episode.evidence);
});

test('the root call id is omitted when it is the same call', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store);
  const context = fakeExec('session-test', p.home, { callId: 'call-same', rootCallId: 'call-same' });

  const written = await tools.loci_record.execute(episode, context);
  const stored = p.store.get(written.entry.id).entry;

  assert.equal(stored.evidence.callId, 'call-same');
  assert.equal(stored.evidence.rootCallId, undefined, 'a root id that repeats the call id carries no information');
});

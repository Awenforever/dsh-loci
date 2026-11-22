import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fakeExec, openTestStore } from '../helpers.mjs';
import { createTools } from '../../src/host/tools/tools.js';
import { DEFAULTS } from '../../src/host/config.js';

/**
 * The byte budget at its three exits.
 *
 * A number that only exists in a module is not a feature: the writer has to see it when it writes, the reader when it recalls, and the
 * reviser when it compresses. These tests drive the actual tools and read the text a model would see.
 */

function toolsFor(store) {
  return Object.fromEntries(
    createTools({ store, config: (key) => DEFAULTS[key], log: undefined, hostVersion: 'x' }).map((tool) => [tool.name, tool]),
  );
}

const long = '这是一段很长的记忆正文，用来测试字节预算是否会被触发。'.repeat(40); // ≈ 2400 B of CJK
const episode = (title, body) => ({
  class: 'episode',
  title,
  body,
  situation: 'a',
  attempt: 'b',
  outcome: 'c',
  next: 'd',
  evidence: body.slice(0, 200),
});

test('a write reports its size against the entrance allowance, and a long one says it is over', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store);
  const context = fakeExec('session-budget', p.home);

  const small = await tools.loci_record.execute(episode('短的一条', '短正文'), context);
  assert.equal(small.budget.over, 'none', 'a short entry is inside the anchor');
  assert.equal(small.budget.suggested, DEFAULTS.budgetAnchorBytes, 'a new entry is measured at the entrance');

  const big = await tools.loci_record.execute(episode('很长的一条', long), context);
  assert.equal(big.budget.over, 'hard', 'past the hard line');
  assert.ok(big.budget.bytes > big.budget.hard);

  const text = tools.loci_record.output.render({}, big)[0].text;
  assert.match(text, /OVER the hard line/, 'the writer is told, in the answer, at the moment it can still fix it');
});

test('a recall line says how big each entry is and what it is allowed', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store);
  const context = fakeExec('session-budget', p.home);
  await tools.loci_record.execute(episode('预算测试记忆', '正文够短，便于断言'), context);

  const found = await tools.loci_recall.execute({ query: '预算测试' }, context);
  const entry = found.groups.episode[0];
  assert.ok(Number.isFinite(entry.bytes), 'the entry carries its size');
  assert.ok(Number.isFinite(entry.suggested) && Number.isFinite(entry.hard), 'and its allowance');
  assert.ok(Number.isFinite(entry.p), 'the allowance was computed from a real position');

  const text = tools.loci_recall.output.render({}, found)[0].text;
  assert.match(text, /\d+B ≤\d+B/, 'the rendered line pairs the size with the allowance');
});

test('a rewrite reports what it did to the size', async (t) => {
  const p = openTestStore(t);
  const tools = toolsFor(p.store);
  const context = fakeExec('session-budget', p.home);
  const written = await tools.loci_record.execute(episode('待压缩的一条', long), context);

  const revised = await tools.loci_revise.execute(
    { action: 'compress', id: written.entry.id, reason: 'over the allowance', content: '压缩后的短正文。' },
    context,
  );
  assert.ok(revised.size.before > revised.size.after, 'compression made it smaller');
  assert.equal(revised.size.over, 'none', 'and brought it back inside the allowance');

  const text = tools.loci_revise.output.render({}, revised)[0].text;
  assert.match(text, /size: \d+B → \d+B/, 'the answer carries before and after, because "compressed" without a number is a claim');
  assert.match(text, /within the allowance/);
});

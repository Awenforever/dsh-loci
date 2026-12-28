import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTools } from '../../src/host/tools/tools.js';
import { configReader, fakeExec, openTestStore } from '../helpers.mjs';

/**
 * Round 226 (8.6.177) — the host tool feedback confirms the stored boundary exceptions.
 *
 * Observed on the 8.6.176 source with probe-r227-record-feedback.mjs (throwaway openTestStore home, real Store +
 * createTools, direct execute + output.render; canonical before/after exit 0, own stderr 0 bytes, cleanup removed,
 * loci-test-* residual 0):
 *   before: loci_record boundary with exceptions [' read-only dashboards ', 'staging replica\tsecond',
 *     'read-only dashboards'] printed only the saved line and budget line — no exceptions confirmation (stored
 *     ['read-only dashboards', 'staging replica\tsecond']). loci_revise modify with exceptions ['staging replica only']
 *     printed 'updated fields: exceptions' but not the list; clearing with [] printed only 'updated fields: exceptions'
 *     with no sign that none remain. A plain boundary and an episode printed their usual two lines.
 *   after: the record output adds 'exceptions: read-only dashboards; staging replica second' (stored trim/dedupe kept,
 *     internal tab folded to a space, stored array still raw); revise with exceptions adds 'exceptions: staging replica
 *     only'; clearing adds 'exceptions: (none)'; a plain boundary and an episode are byte-for-byte unchanged.
 * Fix (src/host/tools/tools.js only, two lines of output logic in renderWrite and renderRevise): renderWrite echoes the
 * stored exceptions for a boundary that carries any; renderRevise echoes the stored list (or '(none)' when empty) when
 * fieldsUpdated includes 'exceptions'. Both fold each item with renderLine. Storage, schemas, validation and other
 * renderers are unchanged.
 */
function mount(t) {
  const opened = openTestStore(t);
  const tools = Object.fromEntries(createTools({ store: opened.store, config: configReader(), log: undefined }).map((d) => [d.name, d]));
  const exec = fakeExec('session-r227', opened.home);
  const record = (args) => tools.loci_record.execute({ class: 'boundary', body: 'Body.', constraint: 'always prefer local tooling', strength: 'hard', evidence: 'probe r227', ...args }, exec);
  const text = (name, value) => tools[name].output.render({}, value)[0].text;
  return { ...opened, tools, exec, record, text };
}

test('loci_record echoes the stored boundary exceptions (trimmed, deduped, folded) and leaves plain boundaries and episodes unchanged', async (t) => {
  const h = mount(t);
  const rec = await h.record({ title: 'Tooling rule', exceptions: [' read-only dashboards ', 'staging replica\tsecond', 'read-only dashboards'] });
  assert.deepEqual(rec.entry.exceptions, ['read-only dashboards', 'staging replica\tsecond'], 'stored: trimmed and deduped, internal tab kept');
  const out = h.text('loci_record', rec);
  const lines = out.split(/\r?\n/);
  assert.ok(lines.includes('exceptions: read-only dashboards; staging replica second'), 'feedback shows the stored list with tabs folded: ' + out);
  assert.equal(lines.some((l) => l.includes('\t')), false, 'no raw tab in the feedback');
  assert.equal(lines.filter((l) => l.startsWith('exceptions:')).length, 1, 'exactly one exceptions line');
  // healthy controls: no exceptions -> no new line, byte-identical to the pre-change shape
  const plain = await h.record({ title: 'No exception rule' });
  const plainOut = h.text('loci_record', plain);
  assert.equal(/^exceptions:/m.test(plainOut), false, 'plain boundary keeps no exceptions line');
  const plainLines = plainOut.split(/\r?\n/);
  assert.equal(plainLines.length, 2, 'plain boundary feedback is the saved line + budget line');
  assert.ok(/^saved m_[A-Z0-9]+@1 · active · boundary · workspace:workspace$/.test(plainLines[0]));
  assert.match(plainLines[1], /^5B of 1850B allowed at the entrance \(hard 2467B\)/);
  const ep = await h.tools.loci_record.execute({ class: 'episode', title: 'An episode', body: 'Episode body.', situation: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: 'probe r227' }, h.exec);
  const epOut = h.text('loci_record', ep);
  assert.equal(/^exceptions:/m.test(epOut), false);
  assert.equal(epOut.split(/\r?\n/).length, 2);
  // a single exception and multiple exceptions both echo; a duplicate-only list echoes the deduped form
  const one = await h.record({ title: 'One exception rule', exceptions: ['only this'] });
  assert.ok(h.text('loci_record', one).split(/\r?\n/).includes('exceptions: only this'));
  const dup = await h.record({ title: 'Duplicate rule', exceptions: ['same', ' same '] });
  assert.deepEqual(dup.entry.exceptions, ['same']);
  assert.ok(h.text('loci_record', dup).split(/\r?\n/).includes('exceptions: same'));
});

test('loci_revise echoes the stored exceptions when it changes them (replace and clear) and stays quiet when untouched', async (t) => {
  const h = mount(t);
  const rec = await h.record({ title: 'Tooling rule', exceptions: ['first', 'second'] });
  const id = rec.entry.id;
  const revise = (args) => h.tools.loci_revise.execute({ id, action: 'modify', reason: 'r227', ...args }, h.exec);
  // untouched by a constraint-only modify: list kept, no exceptions line in the feedback
  const c = await revise({ content: 'Body.', constraint: 'always prefer local tooling even more' });
  assert.deepEqual(c.entry.exceptions, ['first', 'second']);
  assert.deepEqual(c.fieldsUpdated, ['constraint']);
  const cOut = h.text('loci_revise', c);
  assert.equal(/^exceptions:/m.test(cOut), false, 'constraint-only revise does not echo the untouched list');
  assert.ok(cOut.split(/\r?\n/).includes('updated fields: constraint'));
  // replace: list echoed, folded
  const r = await revise({ content: 'Body revised.', exceptions: [' third ', 'fourth\twith tab', 'third'] });
  assert.deepEqual(r.entry.exceptions, ['third', 'fourth\twith tab']);
  assert.deepEqual(r.fieldsUpdated, ['exceptions']);
  const rOut = h.text('loci_revise', r);
  const rLines = rOut.split(/\r?\n/);
  assert.ok(rLines.includes('updated fields: exceptions'));
  assert.ok(rLines.includes('exceptions: third; fourth with tab'), 'stored list echoed with tab folded: ' + rOut);
  assert.equal(rLines.some((l) => l.includes('\t')), false);
  // a later wording-only modify keeps the list and prints no exceptions line
  const w = await revise({ content: 'Body reworded.', change: 'wording' });
  assert.deepEqual(w.entry.exceptions, ['third', 'fourth\twith tab']);
  assert.equal(/^exceptions:/m.test(h.text('loci_revise', w)), false);
  // clear: explicit (none), no stale value
  const clear = await revise({ content: 'Body cleared.', exceptions: [] });
  assert.deepEqual(clear.entry.exceptions, []);
  assert.deepEqual(clear.fieldsUpdated, ['exceptions']);
  const clearOut = h.text('loci_revise', clear);
  assert.ok(clearOut.split(/\r?\n/).includes('exceptions: (none)'), 'clearing says none remain: ' + clearOut);
  assert.equal(clearOut.includes('third') || clearOut.includes('fourth'), false, 'no stale exception value in the clear feedback');
  assert.equal(clearOut.split(/\r?\n/).filter((l) => l.startsWith('exceptions:')).length, 1);
  // structured entry still raw; stored list matches what the feedback said
  assert.deepEqual(h.store.get(id).entry.exceptions, []);
});

test('loci_revise feedback does not echo exceptions for non-exception edits on an episode and only for boundaries when exceptions changed', async (t) => {
  const h = mount(t);
  const ep = await h.tools.loci_record.execute({ class: 'episode', title: 'Plain episode', body: 'Body.', situation: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: 'probe r227' }, h.exec);
  const rev = await h.tools.loci_revise.execute({ id: ep.entry.id, action: 'modify', content: 'Body changed.', reason: 'r227', next: 'new next' }, h.exec);
  const out = h.text('loci_revise', rev);
  assert.equal(/^exceptions:/m.test(out), false, 'episode revise prints no exceptions line');
  assert.ok(out.split(/\r?\n/).includes('updated fields: next'));
  assert.equal(/^exceptions:/m.test(h.text('loci_record', ep)), false, 'episode record prints no exceptions line');
  // boundary record with a single weird-but-valid item is echoed on one line and never splits the feedback
  const b = await h.record({ title: 'Spacing rule', exceptions: ['  spaced   value  '] });
  assert.deepEqual(b.entry.exceptions, ['spaced   value']);
  const bOut = h.text('loci_record', b);
  assert.ok(bOut.split(/\r?\n/).includes('exceptions: spaced value'), 'repeated internal spaces fold in the echo: ' + bOut);
  assert.equal(bOut.split(/\r?\n/).filter((l) => l.startsWith('exceptions:')).length, 1);
});

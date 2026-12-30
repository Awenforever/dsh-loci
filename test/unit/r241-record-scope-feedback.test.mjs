import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTools } from '../../src/host/tools/tools.js';
import { configReader, fakeExec, openTestStore } from '../helpers.mjs';

/**
 * Round 241 (8.6.189) — write-path feedback is wired to loci_record again, with a current-lifecycle meaning.
 *
 * Observed on the 8.6.188 source: `tools.js` imported `writeFeedback` but no tool called it (the old `loci_write` was
 * removed in the tool consolidation), although `renderWrite` still rendered `value.feedback` as `note:` lines. The
 * old implementation also described a retired candidate review queue and warned after three never-injected writes,
 * which fires for every fresh write before any prompt can include it. The restored feedback is deterministic and
 * actionable: if the stored entry's scope is not among the scopes read by this session, the model is told it will
 * not be injected here.
 */
function mount(t, configOverrides = {}) {
  const opened = openTestStore(t);
  const tools = Object.fromEntries(createTools({ store: opened.store, config: configReader(configOverrides), log: undefined }).map((d) => [d.name, d]));
  const exec = fakeExec('session-r241', opened.home);
  const record = (args) => tools.loci_record.execute({ class: 'episode', title: 'Round 241 entry', body: 'Body.', situation: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: 'r241 probe', ...args }, exec);
  const text = (name, value) => tools[name].output.render({}, value)[0].text;
  return { ...opened, tools, exec, record, text };
}

test('loci_record tells the model when the entry was written to a scope this session does not read', async (t) => {
  // includeGlobal is off: a global entry is stored but this session's read set has no global key.
  const h = mount(t, { includeGlobal: false });
  const written = await h.record({ scope: 'global', title: 'Global rule not readable here' });
  assert.deepEqual(written.entry.scopeKey, 'global:');
  assert.equal(Array.isArray(written.feedback), true, 'feedback rides on the tool result');
  assert.equal(written.feedback.length, 1);
  assert.match(written.feedback[0], /scope this session does not read/);
  assert.match(written.feedback[0], /not be injected here/);
  const out = h.text('loci_record', written);
  assert.ok(out.split(/\r?\n/).includes(`note: ${written.feedback[0]}`), 'rendered output carries the note line: ' + out);

  // A workspace write is in the session's read set: no note and no output change.
  const visible = await h.record({ scope: 'workspace', title: 'Workspace entry visible here' });
  assert.equal(visible.feedback, undefined, 'no feedback property when there is nothing to say');
  assert.equal(h.text('loci_record', visible).includes('note: '), false);
});

test('loci_record stays quiet for a readable global write by default, so existing tool output keeps its shape', async (t) => {
  const h = mount(t);
  const written = await h.record({ scope: 'global', title: 'Global rule readable by default' });
  assert.equal(written.feedback, undefined);
  const lines = h.text('loci_record', written).split(/\r?\n/);
  assert.equal(lines.length, 2, 'saved line + budget line, no note');
});

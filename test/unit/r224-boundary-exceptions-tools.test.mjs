import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createTools } from '../../src/host/tools/tools.js';
import { configReader, fakeExec, openTestStore } from '../helpers.mjs';

/**
 * Round 223 (8.6.174) — a boundary's explicit exceptions were readable everywhere (host loci_get / loci_recall,
 * MCP loci_get, CLI show, panel) and writable by the panel / boundary-op, but the host model tools had no
 * `exceptions` input at all. Observed on the 8.6.173 source with probe-r224-exceptions.mjs (throwaway
 * openTestStore home, real Store + createTools, direct execute calls; before exit 0, own stderr 0, cleanup removed;
 * after the same):
 *   before: loci_record schema had no exceptions (and additionalProperties false, so a real host call refuses the
 *     key); a direct handler call with exceptions [' read-only dashboards ', 'staging replica', 'read-only dashboards']
 *     returned ok with the stored exceptions empty and loci_get showed only `strength: hard`; a boundary recorded with
 *     exceptions ['bad\nline'] was accepted with stored exceptions [] (and an episode with exceptions was accepted);
 *     loci_revise modify with exceptions ['staging replica only'] / [] / ['bad\nline'] / 'not-an-array' all returned ok
 *     but left the stored exceptions empty — there was no way for the model to add, change or clear an exception.
 *   after: record boundary → stored ['read-only dashboards', 'staging replica'] (trimmed, deduped) and loci_get shows
 *     `exceptions: read-only dashboards; staging replica`; record episode with exceptions refused (`exceptions can only
 *     be set on a boundary`); record boundary ['bad\nline'] refused with the single-line message and no row written;
 *     revise replace → ['staging replica only'] with fieldsUpdated ['exceptions']; revise without exceptions keeps the
 *     list; revise [] clears it; revise ['bad\nline'] / 'not-an-array' refused without a new revision (revision stayed
 *     4); revise an episode with exceptions refused.
 * Fix (src/host/tools/tools.js only): loci_record boundary accepts `exceptions` (strList max 20 items, 300 chars each,
 * then dedupe; Store.write still enforces the single-line rule through assertSingleLineExceptions); loci_revise
 * modify boundary accepts `exceptions` (same parsing, [] clears, omitted keeps); other classes refuse the field;
 * fieldsHint / claim-reversal labels / error text / schemas / descriptions mention exceptions. Storage, rendering,
 * MCP, CLI, panel and boundary-op are unchanged.
 */
function mount(t) {
  const opened = openTestStore(t);
  const tools = Object.fromEntries(createTools({ store: opened.store, config: configReader(), log: undefined }).map((d) => [d.name, d]));
  const exec = fakeExec('session-r224', opened.home);
  const getText = async (id) => tools.loci_get.output.render({}, await tools.loci_get.execute({ id }, exec))[0].text;
  return { ...opened, tools, exec, getText };
}
const recordBoundary = (h, title, exceptions) => h.tools.loci_record.execute({
  class: 'boundary', title, body: 'Local tooling first.', constraint: 'always use local tooling', strength: 'hard',
  ...(exceptions === undefined ? {} : { exceptions }), evidence: 'probe r224',
}, h.exec);

test('loci_record boundary stores explicit single-line exceptions (trimmed, deduped) and loci_get shows them', async (t) => {
  const h = mount(t);
  assert.equal(h.tools.loci_record.parameters.properties.exceptions.type, 'array');
  assert.equal(h.tools.loci_revise.parameters.properties.exceptions.type, 'array');
  const v = await recordBoundary(h, 'Prefer local tooling', [' read-only dashboards ', 'staging replica', 'read-only dashboards']);
  assert.deepEqual(v.entry.exceptions, ['read-only dashboards', 'staging replica'], 'trimmed and deduplicated, order kept');
  assert.equal(v.entry.class, 'boundary');
  const text = await h.getText(v.entry.id);
  assert.match(text, /^strength: hard$/m);
  assert.match(text, /^exceptions: read-only dashboards; staging replica$/m);
  // omitted exceptions stay an empty list (existing behaviour)
  const plain = await recordBoundary(h, 'Plain rule', undefined);
  assert.deepEqual(plain.entry.exceptions, []);
  const plainText = await h.getText(plain.entry.id);
  assert.equal(plainText.includes('exceptions:'), false, 'a boundary with no exceptions prints no exceptions line');
});

test('loci_record refuses exceptions on other classes and multi-line or non-array exceptions without writing', async (t) => {
  const h = mount(t);
  await assert.rejects(
    h.tools.loci_record.execute({ class: 'episode', title: 'Episode with exceptions', body: 'b', situation: 's', attempt: 'a', outcome: 'o', next: 'n', exceptions: ['x'], evidence: 'probe' }, h.exec),
    /exceptions can only be set on a boundary/,
  );
  await assert.rejects(
    h.tools.loci_record.execute({ class: 'procedure', title: 'Procedure with exceptions', body: 'b', goal: 'g', steps: ['s'], outcomeKey: 'o', verifyCmd: 'node --version', exceptions: ['x'], evidence: 'probe' }, h.exec),
    /exceptions can only be set on a boundary/,
  );
  await assert.rejects(recordBoundary(h, 'Bad multiline rule', ['bad\nline']), /exceptions must be single-line strings; pass one exception per array item/);
  await assert.rejects(recordBoundary(h, 'Bad type rule', 'not-an-array'), /exceptions must be an array of strings/);
  await assert.rejects(recordBoundary(h, 'Empty item rule', ['ok', '   ']), /exceptions items must be 1\.\.300 characters/);
  const rows = h.store.db.prepare("SELECT title FROM memory WHERE title IN ('Episode with exceptions','Procedure with exceptions','Bad multiline rule','Bad type rule','Empty item rule')").all();
  assert.deepEqual(rows, [], 'refused records write nothing');
  const ok = await recordBoundary(h, 'Good rule after refusals', ['staging replica']);
  assert.deepEqual(ok.entry.exceptions, ['staging replica']);
});

test('loci_revise boundary replaces, keeps and clears exceptions; bad values and other classes are refused without a revision', async (t) => {
  const h = mount(t);
  const b = await recordBoundary(h, 'Tooling rule', ['first', 'second']);
  const id = b.entry.id;
  const revise = (args) => h.tools.loci_revise.execute({ id, action: 'modify', content: 'Local tooling first (revised).', reason: 'r224 test', ...args }, h.exec);
  const r1 = await revise({ exceptions: [' third ', 'fourth', 'third'] });
  assert.deepEqual(r1.entry.exceptions, ['third', 'fourth']);
  assert.deepEqual(r1.fieldsUpdated, ['exceptions']);
  assert.match(await h.getText(id), /^exceptions: third; fourth$/m);
  // constraint only: exceptions omitted keep their previous list, fieldsUpdated names constraint only
  const r2 = await revise({ constraint: 'always prefer local tooling' });
  assert.equal(r2.entry.whenCondition, 'always prefer local tooling');
  assert.deepEqual(r2.entry.exceptions, ['third', 'fourth'], 'omitted exceptions keep the existing list');
  assert.deepEqual(r2.fieldsUpdated, ['constraint']);
  // a claim modify that passes another field (title) but omits the boundary fields names both in the hint
  const r3 = await revise({ content: 'Local tooling is required.', change: 'claim', title: 'Tooling rule (revised)' });
  assert.equal(r3.entry.title, 'Tooling rule (revised)');
  assert.match(r3.fieldsHint ?? '', /structured fields not updated: constraint \/ exceptions keep their previous values/);
  assert.deepEqual(r3.entry.exceptions, ['third', 'fourth']);
  // explicit [] clears the list
  const r4 = await revise({ exceptions: [] });
  assert.deepEqual(r4.entry.exceptions, []);
  assert.deepEqual(r4.fieldsUpdated, ['exceptions']);
  assert.equal((await h.getText(id)).includes('exceptions:'), false, 'cleared exceptions print no exceptions line');
  // bad values are refused before any write; the entry keeps its revision and cleared list
  const revision = h.store.get(id).entry.revision;
  await assert.rejects(revise({ exceptions: ['bad\nline'] }), /exceptions must be single-line strings; pass one exception per array item/);
  await assert.rejects(revise({ exceptions: 'not-an-array' }), /exceptions must be an array of strings/);
  await assert.rejects(revise({ exceptions: ['x'.repeat(301)] }), /exceptions items must be 1\.\.300 characters/);
  assert.equal(h.store.get(id).entry.revision, revision, 'refused revise calls wrote no revision');
  assert.deepEqual(h.store.get(id).entry.exceptions, []);
  // exceptions can only be set on a boundary
  const ep = h.store.write({ scope: 'workspace', scopeKey: b.entry.scopeKey, scopeLabel: 'workspace', class: 'episode', trustSource: 'tool', title: 'Plain episode', body: 'body', whenCondition: 's', attempt: 'a', outcome: 'o', next: 'n', evidence: { quote: 'e' } }).entry;
  await assert.rejects(
    h.tools.loci_revise.execute({ id: ep.id, action: 'modify', content: 'new body', reason: 'x', exceptions: ['x'] }, h.exec),
    /exceptions can only be set on a boundary/,
  );
  assert.equal(h.store.get(ep.id).entry.revision, ep.revision);
});

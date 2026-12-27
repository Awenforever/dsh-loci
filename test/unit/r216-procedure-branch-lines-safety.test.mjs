import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatProcedureBranchLines } from '../../src/host/store/procedure-tree.js';
import { renderSafe } from '../../src/host/inject/sanitize.js';

/**
 * Round 215 (8.6.166) — branch-context lines (CLI `loci get` default identity, MCP `loci_get` default identity, host
 * `loci_get` with renderSafe) keep every field on one safe printable line.
 *
 * Observed on the 8.6.165 source with probe-proctree-branchlines-r215.mjs (pure function, no store/files): current
 * branch when "staging\nfake when", outcome "done ESC[31m\nfake outcome"; sibling when "prod ESC[2Jfake". Default
 * identity → 3 array entries joined to 5 lines, contains_esc true; host renderSafe → ESC stripped but still 5 joined
 * lines with the injected fake when / fake outcome lines (renderSafe keeps newlines). Fix (formatProcedureBranchLines
 * only): each `safe(value)` result goes through the existing outlineFragment (ANSI CSI removal, cleanText, whitespace
 * fold), so the caller's sanitizer still applies and newlines cannot survive on any surface.
 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;
function ctx(overrides = {}) {
  return {
    goal: 'deploy', goalKey: 'deploy', entryListed: true,
    branches: [
      { id: 'm_proc_a', revision: 1, title: 'Deploy service', when: 'staging', outcomeKey: 'done', current: true, interchangeable: false },
      { id: 'm_proc_b', revision: 1, title: 'Deploy to prod', when: 'prod', outcomeKey: 'done too', current: false, interchangeable: false },
    ],
    ...overrides,
  };
}
const hostile = () => ({
  goal: 'deploy', goalKey: 'deploy', entryListed: true,
  branches: [
    { id: 'm_proc_a', revision: 1, title: 'Deploy\nFAKE title', when: 'staging\nfake when', outcomeKey: 'done \u001b[31m\nfake outcome', current: true, interchangeable: false },
    { id: 'm_proc_b', revision: 1, title: 'Deploy <FAKE>\n\nTITLE 😀', when: 'prod\u001b[2Jfake', outcomeKey: 'done\t\u0007too', current: false, interchangeable: false },
  ],
});

test('default identity (CLI / MCP): newlines, ESC and controls stay inline inside the two branch entries', () => {
  const lines = formatProcedureBranchLines(hostile());
  assert.equal(lines.length, 3, 'header + this branch + one sibling');
  assert.equal(lines[0], 'branches under this goal (in use): 2');
  for (const line of lines) assert.equal(line.includes('\n'), false, 'one array entry is one line');
  const joined = lines.join('\n');
  assert.equal(joined.split('\n').length, 3);
  assert.equal(joined.includes('\u001b'), false);
  assert.equal(CONTROL.test(joined), false);
  assert.equal((joined.match(LONE_SURROGATE) || []).length, 0);
  assert.equal(lines[1], '  - this: when: staging fake when · outcome: done fake outcome');
  assert.equal(lines[2], '  - m_proc_b: when: prodfake · outcome: done too · title: Deploy <FAKE> TITLE 😀', 'the whole CSI is removed; prod and fake stand adjacent as stored');
  assert.equal(lines.some((line) => line === 'fake when' || line === 'fake outcome' || line.includes('FAKE title')), false);
});

test('host renderSafe still applies and its output is folded to one line per branch entry', () => {
  const lines = formatProcedureBranchLines(hostile(), renderSafe);
  assert.equal(lines.length, 3);
  for (const line of lines) assert.equal(line.includes('\n'), false);
  const joined = lines.join('\n');
  assert.equal(joined.split('\n').length, 3);
  assert.equal(joined.includes('\u001b'), false);
  assert.equal(CONTROL.test(joined), false);
  assert.equal(lines[1], '  - this: when: staging fake when · outcome: done [31m fake outcome', 'renderSafe strips ESC and outlineFragment folds the newline');
  assert.match(lines[2], /when: prod\[2Jfake · outcome: done too · title: Deploy &lt;FAKE&gt; TITLE 😀$/);
  assert.equal(lines.some((line) => line.startsWith('fake ') || line.startsWith('FAKE ')), false);
});

test('a custom safe callback is still invoked and its result is sanitized; healthy lines are unchanged', () => {
  const seen = [];
  const custom = (value) => { seen.push(value); return `[${value}]`; };
  const lines = formatProcedureBranchLines(ctx(), custom);
  assert.deepEqual(lines, [
    'branches under this goal (in use): 2',
    '  - this: when: [staging] · outcome: [done]',
    '  - m_proc_b: when: [prod] · outcome: [done too] · title: [Deploy to prod]',
  ]);
  assert.deepEqual(seen, ['staging', 'done', 'prod', 'done too', 'Deploy to prod']);
  const unsanitized = formatProcedureBranchLines(ctx(), (value) => `\u001b[1m${value}\nnext`);
  assert.equal(unsanitized.length, 3);
  assert.equal(unsanitized.join('\n').split('\n').length, 3);
  assert.equal(unsanitized.join('\n').includes('\u001b'), false);
  assert.equal(unsanitized[2], '  - m_proc_b: when: prod next · outcome: done too next · title: Deploy to prod next');
  assert.deepEqual(formatProcedureBranchLines(ctx()), [
    'branches under this goal (in use): 2',
    '  - this: when: staging · outcome: done',
    '  - m_proc_b: when: prod · outcome: done too · title: Deploy to prod',
  ]);
});

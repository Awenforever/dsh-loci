import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildProcedureForest, formatProcedureForest } from '../../src/host/store/procedure-tree.js';

/**
 * Round 214 (8.6.165) — the plain-text procedure outline is one safe printable line per structural item.
 *
 * Observed on the 8.6.164 source with probe-proctree-outline-r214.mjs (pure functions, no store/files): a procedure
 * row with newlines/ANSI escapes in title, goal, when and outcome, newline+ANSI in a step, and an emoji placed after
 * 59 ASCII characters in a step produced an outline containing ESC (`contains_esc: true`), 10 lines instead of the 5
 * structural lines (`line_count: 10`, `fake_lines_present: true` — FAKE title / goal2 / fake line / fake outcome /
 * line2 all printed), and one lone high surrogate from the raw UTF-16 `slice(0, 60)` (`lone_surrogates: 1`,
 * `emoji_kept: false`). Fix (only formatProcedureForest + two local helpers, reusing cleanText): each stored fragment
 * passes through ANSI-CSI removal, cleanText (C0/C1 controls become spaces, bidi/format characters dropped) and
 * whitespace folding; previews clip by Unicode code points, never inside a surrogate pair. Machine-readable
 * buildProcedureForest output is unchanged.
 */
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;
function row(overrides = {}) {
  return {
    id: 'm_proc_a', revision: 1, title: 'Deploy service', goal: 'Deploy service', when_condition: 'staging only',
    outcome_key: 'service is running', steps: ['build', 'roll out', 'smoke test'], verify_cmd: 'echo ok', ...overrides,
  };
}

test('control characters, ANSI escapes and newlines cannot break the outline into injected lines', () => {
  const hostile = row({
    id: 'm_proc_outline_probe', title: 'Deploy\nFAKE title', goal: 'deploy \u001b[31m service\ngoal2',
    when_condition: 'when\nfake line', outcome_key: 'done \u001b[0m\nfake outcome',
    steps: ['line1\nline2\u001b[2Jhidden', 'tab\there\u0007bell'],
  });
  const out = formatProcedureForest(buildProcedureForest([hostile]));
  assert.equal(out.includes('\u001b'), false, 'no ESC/ANSI introducer survives');
  assert.equal(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(out), false, 'no C0/C1 control survives');
  assert.equal(out.split('\n').length, 5, 'header + goal + branch + title + steps: exactly five structural lines');
  const lines = out.split('\n');
  assert.equal(lines[1], 'goal: deploy service goal2', 'the whole ANSI CSI sequence is removed, newline becomes a space');
  assert.match(lines[2], /when: when fake line · outcome: done fake outcome · verify: not run$/);
  assert.equal(lines[3], '  │   Deploy FAKE title');
  assert.equal(lines[4], '  │   steps: 2 · line1 line2hidden → tab here bell', 'the newline becomes a space; the whole CSI clears without residue');
  assert.equal(out.includes('FAKE title'), true, 'stored title text is still shown, now inline');
  assert.equal(lines.some((line) => line === 'goal2' || line === 'fake outcome'), false);
});

test('step previews clip by code points: an emoji at the limit survives whole, with no lone surrogate', () => {
  const emojiStep = `${'a'.repeat(59)}😀TAIL`;
  const wideStep = 'b'.repeat(241);
  const out = formatProcedureForest(buildProcedureForest([row({ steps: [emojiStep, wideStep] })]));
  assert.equal((out.match(LONE_SURROGATE) || []).length, 0, 'no unpaired surrogate in the outline');
  const stepsLine = out.split('\n').find((line) => line.includes('steps: 2'));
  assert.equal(stepsLine, `  │   steps: 2 · ${'a'.repeat(59)}😀… → ${'b'.repeat(60)}…`);
  // Each long step preview keeps its first 60 code points plus an ellipsis; the joined preview is clipped to 240 + ellipsis.
  const points = Array.from(stepsLine.split(' · ').pop());
  assert.ok(points.length <= 241);
  assert.equal(points.at(-1), '…');
});

test('a healthy outline reads exactly as before; machine-readable forest is unchanged', () => {
  const first = row({ id: 'm_proc_a', when_condition: 'staging only', outcome_key: 'service is running' });
  const second = row({ id: 'm_proc_b', when_condition: 'production', outcome_key: 'service is running', title: 'Deploy to prod', steps: ['canary', 'roll out'] });
  const forest = buildProcedureForest([first, second]);
  const out = formatProcedureForest(forest);
  assert.equal(out, [
    'procedures 2 · goals 1 · multi-branch goals 1 · interchangeable groups 1',
    'goal: Deploy service  (2 branches)',
    '  ├─ m_proc_b rev 1 · when: production · outcome: service is running · verify: not run',
    '  │   Deploy to prod',
    '  │   steps: 2 · canary → roll out',
    '  ├─ m_proc_a rev 1 · when: staging only · outcome: service is running · verify: not run',
    '  │   Deploy service',
    '  │   steps: 3 · build → roll out → smoke test',
    '  ⇄ interchangeable outcome "service is running": m_proc_a, m_proc_b',
  ].join('\n'));
  assert.deepEqual(forest.roots[0].branches.map((branch) => branch.id), ['m_proc_b', 'm_proc_a'], 'machine-readable order/content unchanged');
  assert.deepEqual(forest.roots[0].branches[0].steps, ['canary', 'roll out']);
  assert.deepEqual(forest.roots[0].branches[1].steps, ['build', 'roll out', 'smoke test']);
});

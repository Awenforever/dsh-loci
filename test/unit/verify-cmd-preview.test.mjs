import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { buildVerifyPreview, classifyVerifyCmd } from '../../src/host/verify-cmd-preview.js';

test('verifyCmd preview is read-only static code: no child_process import, spawn/exec or network call', () => {
  const source = readFileSync('src/host/verify-cmd-preview.js', 'utf8');
  assert.doesNotMatch(source, /from\s+['"](?:node:)?child_process['"]/);
  assert.doesNotMatch(source, /\b(?:spawnSync|execSync|execFile|execFileSync|spawn|exec)\s*\(/);
  assert.doesNotMatch(source, /\bfetch\s*\(/);
});

test('verifyCmd preview classifies without approving anything and marks every item not_run', () => {
  const preview = buildVerifyPreview([
    { id: 'a', title: 'local parser', verify_cmd: 'node -e "console.log(1)"' },
    { id: 'b', title: 'remote template', verify_cmd: 'ssh <host> "uptime"' },
    { id: 'c', title: 'prose', verify_cmd: '在中心目录运行检查并贴出结果' },
  ]);
  assert.equal(preview.mode, 'preview');
  assert.equal(preview.executed, false);
  assert.equal(preview.total, 3);
  assert.deepEqual(preview.counts, { concrete_command: 1, template_or_mixed: 1, prose_or_expression: 1 });
  assert.equal(preview.items.find((item) => item.id === 'a').category, 'concrete_command');
  assert.ok(preview.items.every((item) => item.execution === 'not_run'));
  assert.match(preview.note, /No verifyCmd was executed/);
  assert.match(preview.note, /not a safety\/current-runnability verdict/);
  assert.ok(classifyVerifyCmd('Remove-Item -Recurse C:\\tmp\\example').flags.includes('write_or_state_change'));
  assert.ok(classifyVerifyCmd('ssh nas "git status"').flags.includes('remote_or_network'));
});

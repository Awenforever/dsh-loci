import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { auditVerifyCmds, classifyVerifyCmd } from '../../scripts/lab/verify-cmd-audit.mjs';

/**
 * These tests cover the pure static classifier. They deliberately use small synthetic examples, not live memory
 * commands: the audit tool must never execute anything, and testing it must not either.
 */
test('verifyCmd audit is a read-only static tool: no child_process import or spawn/exec call', () => {
  const source = readFileSync('scripts/lab/verify-cmd-audit.mjs', 'utf8');
  assert.doesNotMatch(source, /from\s+['"](?:node:)?child_process['"]/);
  assert.doesNotMatch(source, /require\s*\(\s*['"](?:node:)?child_process['"]\s*\)/);
  assert.doesNotMatch(source, /\b(?:spawnSync|execSync|execFile|execFileSync|spawn|exec)\s*\(/);
  assert.match(source, /new DatabaseSync\(dbPath, \{ readOnly: true \}\)/);
});

test('classifier separates concrete commands, templates/mixed text and prose/expressions', () => {
  assert.equal(classifyVerifyCmd('node --check "src/example.js"').category, 'concrete_command');
  assert.equal(classifyVerifyCmd('ssh <host> "powershell -File <script>.ps1"').category, 'template_or_mixed');
  assert.ok(classifyVerifyCmd('ssh <host> "powershell -File <script>.ps1"').placeholders.includes('<host>'));
  assert.equal(classifyVerifyCmd('valentines: `node app.js --profile web` 启动后，在页面内 fetch /ping').category, 'prose_or_expression');
  assert.equal(classifyVerifyCmd('CDP eval probe-anchor.js on port 20195 → all < 250ms').category, 'prose_or_expression');
  assert.equal(classifyVerifyCmd('node t3.mjs # 期望输出 IM OK').category, 'template_or_mixed');
  assert.equal(classifyVerifyCmd('$p="x"; & "$py\\python3.exe" check.py').category, 'template_or_mixed');
  assert.ok(classifyVerifyCmd('$p="x"; & "$py\\python3.exe" check.py').placeholders.includes('$py'));
  assert.ok(!classifyVerifyCmd('$p="x"; Write-Output $p').placeholders.includes('$p'), 'assigned local variables are not placeholders');
});

test('risk flags are hints only, and the audit never claims a safety verdict', () => {
  const remove = classifyVerifyCmd('Remove-Item -Recurse C:\\temp\\example');
  assert.ok(remove.flags.includes('write_or_state_change'));
  const remote = classifyVerifyCmd('ssh nas "git status --short"');
  assert.ok(remote.flags.includes('remote_or_network'));
  const readLocal = classifyVerifyCmd('Get-Content README.md -TotalCount 5');
  assert.ok(!readLocal.flags.includes('write_or_state_change'));
  assert.equal(readLocal.category, 'concrete_command');
  const result = auditVerifyCmds([
    { id: 'a', title: 'concrete', verify_cmd: 'Get-Content README.md' },
    { id: 'b', title: 'template', verify_cmd: 'ssh <host> uptime' },
    { id: 'c', title: 'prose', verify_cmd: '在中心目录运行检查并贴出结果' },
  ]);
  assert.equal(result.total, 3);
  assert.deepEqual(result.categoryCounts, { concrete_command: 1, template_or_mixed: 1, prose_or_expression: 1 });
  assert.match(result.note, /no verifyCmd was executed/i);
  assert.match(result.note, /not a safety or current-runnability verdict/i);
});

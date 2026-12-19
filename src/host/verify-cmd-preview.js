/**
 * verifyCmd preview — read-only static classification for the RFC §8.2 "preview" stage (2026-12-20).
 *
 * This module NEVER executes a verifyCmd: there is no child_process import, no spawn/exec, no shell, no network.
 * It only classifies stored command text into concrete / template-or-mixed / prose-or-expression and attaches risk
 * hints for a human reviewer. `concrete` is NOT a safety or current-runnability verdict; no candidate is approved by
 * this module. Actual execution requires the user-triggered, per-command-consent, isolated MVP described in RFC §8.2.
 *
 * @module dsh-loci/verify-cmd-preview
 */

const AUTO_VARS = new Set(['env', 'null', 'true', 'false', 'LASTEXITCODE', '_', 'PSHOME', 'PID', 'Error']);

function placeholderTokens(text) {
  const found = new Set();
  for (const match of text.matchAll(/<[^<>\s][^<>]*>/g)) found.add(match[0]);
  if (/\buser@host\b/.test(text)) found.add('user@host');
  if (/\.\.\./.test(text)) found.add('ellipsis(...)');
  for (const match of text.matchAll(/(?<!`)\$(?!env:|script:|global:|local:|_)\.?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1];
    if (AUTO_VARS.has(name) || AUTO_VARS.has(name.toLowerCase())) continue;
    const assigned = new RegExp(`\\$${name}\\s*=`, 'i').test(text);
    if (!assigned) found.add(`$${name}`);
  }
  return [...found];
}

/** Classify one verifyCmd text purely statically. */
export function classifyVerifyCmd(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const flags = new Set();
  if (!text) return { category: 'prose_or_expression', placeholders: [], flags: ['empty'], why: ['empty command'] };
  const proseStart = /^[\u3400-\u9fff]/u.test(text) || /^valentines:/i.test(text) || /^CDP\b/.test(text) || /^JSON\.stringify\s*\(/.test(text);
  const mixedMarkers =
    /->\s*(?:exit|expected|期望)/i.test(text) ||
    /\(expect\b/i.test(text) ||
    /与本地\s*Get-FileHash\s*比对/i.test(text) ||
    /#\s*(?:期望|返回|目标版本)/.test(text);
  const placeholders = placeholderTokens(text);
  const why = [];
  if (proseStart) why.push('starts as prose/console expression');
  if (mixedMarkers) why.push('expected output or prose mixed into command');
  if (placeholders.length) why.push(`placeholders/unbound: ${placeholders.join(', ')}`);
  const category = proseStart ? 'prose_or_expression' : placeholders.length || mixedMarkers ? 'template_or_mixed' : 'concrete_command';
  if (/\b(?:ssh|scp|curl|wget|npm|pip|docker|adb|wsl(?:\.exe)?|Invoke-WebRequest)\b|https?:\/\//i.test(text)) flags.add('remote_or_network');
  if (/\b(?:rm|del|Remove-Item|mv|cp|scp|Set-Content|New-Item|Out-File|Start-Process|Stop-Process|Stop-Service|Restart-Service|Start-Service|taskkill|shutdown|format)\b|git\s+(?:push|commit|merge|reset|checkout)|npm\s+(?:publish|install|add|upgrade|ci)|docker\s+run|\binstall\b|\buninstall\b/i.test(text)) flags.add('write_or_state_change');
  if (/\bRunLevel\s+Highest\b|\bSYSTEM\b|\bsudo\b|\belevat/i.test(text)) flags.add('privilege_or_system');
  if (/id_tailnet|\.ssh\b|credentials?\b|password|\bsecret\b|\btoken\b/i.test(text)) flags.add('credential_or_secret_reference');
  if (/\b(?:node|python|python3|powershell|pwsh|cmd\.exe|wsl|docker|adb)\b|\.ps1\b|\.mjs\b|\.py\b/i.test(text)) flags.add('script_or_interpreter');
  if (placeholders.length) flags.add('placeholder_or_unbound');
  if (mixedMarkers) flags.add('mixed_prose_or_expected_output');
  if (/[A-Za-z]:\\|%TEMP%|\$env:TEMP|\\Temp\\|\/mnt\//i.test(text)) flags.add('env_or_absolute_path');
  return { category, placeholders, flags: [...flags].sort(), why };
}

/** Build a read-only preview for a list of `{id,title,verify_cmd}` rows. */
export function buildVerifyPreview(rows) {
  const items = rows.map((row, index) => ({
    n: index + 1,
    id: row.id,
    title: String(row.title ?? '').replace(/\s+/g, ' ').slice(0, 120),
    ...classifyVerifyCmd(row.verify_cmd),
    execution: 'not_run',
  }));
  const counts = { concrete_command: 0, template_or_mixed: 0, prose_or_expression: 0 };
  const flagCounts = {};
  for (const item of items) {
    counts[item.category] += 1;
    for (const flag of item.flags) flagCounts[flag] = (flagCounts[flag] ?? 0) + 1;
  }
  return {
    mode: 'preview',
    executed: false,
    note: 'Read-only static preview. No verifyCmd was executed; concrete_command is not a safety/current-runnability verdict and no command is approved here.',
    total: items.length,
    counts,
    flagCounts,
    items,
  };
}

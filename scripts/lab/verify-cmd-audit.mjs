#!/usr/bin/env node
/**
 * Static, read-only audit of stored `verifyCmd` strings. It NEVER executes them: there is no child_process import,
 * no shell, no network, no store write in this file. Its output is an aid for human safety review, not a verdict that
 * a command is safe or currently runnable.
 *
 * Usage: node --disable-warning=ExperimentalWarning scripts/lab/verify-cmd-audit.mjs [--db <memory.db>] [--json]
 */

import { DatabaseSync } from 'node:sqlite';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const AUTO_VARS = new Set(['env', 'null', 'true', 'false', 'LASTEXITCODE', '_', 'PSHOME', 'PID', 'Error']);

function containsCjkAtStart(text) {
  return /^[\u3400-\u9fff]/u.test(text);
}

function placeholderTokens(text) {
  const found = new Set();
  for (const match of text.matchAll(/<[^<>\s][^<>]*>/g)) found.add(match[0]);
  if (/\buser@host\b/.test(text)) found.add('user@host');
  if (/\.\.\./.test(text)) found.add('ellipsis(...)');
  // Local PowerShell variables used without an assignment earlier in the one-liner (env: vars are environment refs).
  for (const match of text.matchAll(/(?<!`)\$(?!env:|script:|global:|local:|_)\.?([A-Za-z_][A-Za-z0-9_]*)/g)) {
    const name = match[1];
    if (AUTO_VARS.has(name) || AUTO_VARS.has(name.toLowerCase())) continue;
    const assigned = new RegExp(`\\$${name}\\s*=`, 'i').test(text);
    if (!assigned) found.add(`$${name}`);
  }
  return [...found];
}

/**
 * Classify one verifyCmd from its text alone. Pure and deterministic; never executes anything.
 * Categories: `prose_or_expression` (not a shell command), `template_or_mixed` (needs substitutions or cleanup),
 * `concrete_command` (no placeholder/unbound variable/mixed prose detected — still not a safety or runnability verdict).
 */
export function classifyVerifyCmd(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const flags = new Set();
  if (!text) return { category: 'prose_or_expression', placeholders: [], flags: ['empty'], why: ['empty command'] };

  const proseStart =
    containsCjkAtStart(text) || /^valentines:/i.test(text) || /^CDP\b/.test(text) || /^JSON\.stringify\s*\(/.test(text);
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

  let category = 'concrete_command';
  if (proseStart) category = 'prose_or_expression';
  else if (placeholders.length || mixedMarkers) category = 'template_or_mixed';

  // Risk hints for a human reviewer. Presence of a flag never means unsafe by itself; absence is not a safety proof.
  if (/\b(?:ssh|scp|curl|wget|npm|pip|docker|adb|wsl(?:\.exe)?|Invoke-WebRequest)\b|https?:\/\//i.test(text)) flags.add('remote_or_network');
  if (/\b(?:rm|del|Remove-Item|mv|cp|scp|Set-Content|New-Item|Out-File|Start-Process|Stop-Process|Stop-Service|Restart-Service|Start-Service|taskkill|shutdown|format)\b|git\s+(?:push|commit|merge|reset|checkout)|npm\s+(?:publish|install|add|upgrade|ci)|docker\s+run|\binstall\b|\buninstall\b/i.test(text)) flags.add('write_or_state_change');
  if (/\bRunLevel\s+Highest\b|\bSYSTEM\b|\bsudo\b|\belevat/i.test(text)) flags.add('privilege_or_system');
  if (/id_tailnet|\.ssh\b|credentials?\b|password|\bsecret\b|\btoken\b/i.test(text)) flags.add('credential_or_secret_reference');
  if (/\b(?:node|python|python3|powershell|pwsh|cmd\.exe|wsl|docker|adb)\b|\.ps1\b|\.mjs\b|\.py\b/i.test(text)) flags.add('script_or_interpreter');
  if (placeholders.length) flags.add('placeholder_or_unbound');
  if (mixedMarkers) flags.add('mixed_prose_or_expected_output');
  if (/[A-Za-z]:\\|%TEMP%|\$env:TEMP|\\Temp\\|%TEMP%|\/mnt\//i.test(text)) flags.add('env_or_absolute_path');

  return { category, placeholders, flags: [...flags].sort(), why };
}

export function auditVerifyCmds(rows) {
  const items = rows.map((row, index) => ({
    n: index + 1,
    id: row.id,
    title: String(row.title ?? '').replace(/\s+/g, ' ').slice(0, 120),
    ...classifyVerifyCmd(row.verify_cmd),
  }));
  const categoryCounts = { concrete_command: 0, template_or_mixed: 0, prose_or_expression: 0 };
  const flagCounts = {};
  for (const item of items) {
    categoryCounts[item.category] += 1;
    for (const flag of item.flags) flagCounts[flag] = (flagCounts[flag] ?? 0) + 1;
  }
  return {
    note: 'Static text audit only; no verifyCmd was executed. concrete_command is not a safety or current-runnability verdict.',
    total: items.length,
    categoryCounts,
    flagCounts,
    items,
  };
}

function defaultDbPath() {
  const home = process.env.DSH_HOME || join(homedir(), '.dsh');
  return join(home, 'memory', 'loci', 'memory.db');
}

function loadRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    return db.prepare("SELECT id, title, verify_cmd FROM memory WHERE status='active' AND valid_to IS NULL AND class='procedure' ORDER BY ord").all();
  } finally {
    db.close();
  }
}

const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (invokedDirectly) {
  const args = process.argv.slice(2);
  const dbIndex = args.indexOf('--db');
  const dbPath = dbIndex >= 0 ? args[dbIndex + 1] : defaultDbPath();
  if (!existsSync(dbPath)) {
    console.error(`verify-cmd-audit: store not found: ${dbPath}`);
    process.exit(2);
  }
  const result = auditVerifyCmds(loadRows(dbPath));
  if (args.includes('--json')) {
    console.log(JSON.stringify({ db: dbPath, ...result }, null, 2));
  } else {
    console.log('verifyCmd static audit — READ-ONLY, NO COMMAND EXECUTED');
    console.log(`store: ${dbPath}`);
    console.log(`active procedures: ${result.total}`);
    console.log(`categories: concrete_command ${result.categoryCounts.concrete_command} · template_or_mixed ${result.categoryCounts.template_or_mixed} · prose_or_expression ${result.categoryCounts.prose_or_expression}`);
    console.log('flag counts:', JSON.stringify(result.flagCounts));
    console.log('concrete_command candidates for human safety review (first 60):');
    for (const item of result.items.filter((i) => i.category === 'concrete_command').slice(0, 60)) {
      console.log(`  #${String(item.n).padStart(2, '0')} ${item.id} ${item.title.slice(0, 56)} :: [${item.flags.join(', ') || 'no static flag'}]`);
    }
    console.log('NOTE: static classification only; no command was run; concrete_command is not a safety/runnability verdict.');
  }
}

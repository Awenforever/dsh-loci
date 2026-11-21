/**
 * Sample the DSH renderer's CPU without needing to know its pid.
 *
 * Written for one specific question: an empty conversation still costs about half a core, and the only continuous animation on
 * that page is the sidebar's state dot for a running session. If the cost is that dot forcing a large layer to re-raster, then
 * with every session idle — no dot spinning — the number should collapse.
 *
 *   node scripts/perf/sample-cpu.mjs            12 windows of 5s (default)
 *   node scripts/perf/sample-cpu.mjs 12 5
 *
 * Reports per-window percentages plus min/median/max, so a flat line and an occasional spike can be told apart.
 */
import { execFileSync } from 'node:child_process';

const windows = Number(process.argv[2] ?? 12);
const each = Number(process.argv[3] ?? 5);

const ps = (command) =>
  execFileSync('powershell', ['-NoProfile', '-Command', command], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024 }).trim();

function findRenderer() {
  const raw = ps(`
Get-CimInstance Win32_Process -Filter "Name='DeepSeek Harness.exe'" | ForEach-Object {
  if ($_.CommandLine -match '--type=([a-z-]+)') {
    [PSCustomObject]@{ Id = $_.ProcessId; Role = $Matches[1] }
  }
} | ConvertTo-Json -Compress
`);
  const list = JSON.parse(raw || '[]');
  const rows = Array.isArray(list) ? list : [list];
  const renderer = rows.find((row) => row.Role === 'renderer');
  return renderer ? renderer.Id : null;
}

const pid = findRenderer();
if (pid === null) {
  console.log('  no DSH renderer process found — is the app running?');
  process.exit(1);
}

const readCpu = () => {
  const raw = ps(`Get-Process -Id ${pid} -ErrorAction SilentlyContinue | Select-Object CPU | ConvertTo-Json -Compress`);
  return Number(JSON.parse(raw || '{}').CPU ?? 0);
};

console.log(`  renderer pid ${pid} · ${windows} windows of ${each}s\n`);

const samples = [];
let previous = readCpu();
for (let i = 0; i < windows; i += 1) {
  const started = Date.now();
  ps(`Start-Sleep -Seconds ${each}`);
  const now = readCpu();
  const elapsed = (Date.now() - started) / 1000;
  const pct = ((now - previous) / elapsed) * 100;
  previous = now;
  samples.push(pct);
  console.log(`  ${String(i + 1).padStart(2)}  ${pct.toFixed(0).padStart(4)}%  ${'#'.repeat(Math.max(0, Math.round(pct / 3)))}`);
}

const sorted = [...samples].sort((a, b) => a - b);
const median = sorted[Math.floor(sorted.length / 2)];
const mean = samples.reduce((sum, value) => sum + value, 0) / samples.length;
console.log(
  `\n  min ${Math.min(...samples).toFixed(0)}% · median ${median.toFixed(0)}% · mean ${mean.toFixed(0)}% · max ${Math.max(...samples).toFixed(0)}%`,
);
console.log(`  spread ${(Math.max(...samples) - Math.min(...samples)).toFixed(0)} points — a flat line means continuous work, spikes mean periodic`);

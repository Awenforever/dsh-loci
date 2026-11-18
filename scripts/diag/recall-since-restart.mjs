// Has a recall injection happened since the Host restarted?
//
// The audit is a JSONL file, not a table. The stopgap `id` patch was written at ~12:26 and the Host restarted at
// 12:30:43, so the patched module is what runs. If an injection happened after that moment, its session event
// settles whether the patch works; if none has, nothing new could have been damaged.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const CUT = Date.parse('2026-11-18T12:30:43+08:00');
const path = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'audit.jsonl');
const lines = readFileSync(path, 'utf8').split('\n').filter((line) => line.trim() !== '');

const recalls = [];
for (const line of lines) {
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  const event = String(entry.event ?? '');
  if (!event.startsWith('recall')) continue;
  recalls.push({ at: Number(entry.ts ?? entry.at ?? 0), event, session: String(entry.sessionId ?? '').slice(0, 16) });
}

console.log(`audit entries: ${lines.length} · recall entries: ${recalls.length}`);
const recent = recalls.slice(-10);
console.log('\nmost recent recall entries:');
for (const row of recent) {
  console.log(
    `  ${new Date(row.at).toISOString().slice(11, 19)}  ${row.event.padEnd(14)} ${row.session}  ${row.at >= CUT ? 'AFTER restart' : 'before restart'}`,
  );
}

const after = recalls.filter((row) => row.at >= CUT);
console.log(`\nrecall injections after the restart: ${after.length}`);
console.log(
  after.length === 0
    ? 'none yet — no recall message has been written since the patched module loaded'
    : 'at least one — its session event is the ground truth for whether the patch works',
);

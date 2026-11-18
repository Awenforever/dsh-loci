// Is session-log corruption still being written right now?
//
// The defect is "a user/message whose data.id is missing". Rather than assume either way, this decompresses
// every session log, finds `user/message` events whose text is a loci recall block, and reports which of them
// lack an id — split by whether they were written before or after 7.2.0 went live at 2026-11-18 03:22 local.
//
// Read-only.
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const ROOT = join(process.env.USERPROFILE, '.dsh', 'sessions');
const CUTOVER = Date.parse('2026-11-18T03:22:00+08:00');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name === 'session.v4.jsonl.zstd') out.push(path);
  }
  return out;
}

// Windows ships no `zstd` CLI. Node 24 exposes zstd through `node:zlib`, which avoids depending on a tool being
// on PATH — the first version of this script reported "217 unreadable" because it silently did not.
import { readFileSync } from 'node:fs';
import { zstdDecompressSync } from 'node:zlib';

const decompress = (path) => {
  try {
    return zstdDecompressSync(readFileSync(path)).toString('utf8');
  } catch {
    return null;
  }
};

const files = walk(ROOT);
const results = { total: 0, recall: 0, missingId: 0, afterCutover: 0, afterCutoverMissing: 0, unreadable: 0 };
const offenders = [];

for (const path of files) {
  results.total += 1;
  const text = decompress(path);
  if (text === null) {
    results.unreadable += 1;
    continue;
  }
  for (const line of text.split('\n')) {
    if (line.trim() === '') continue;
    let event;
    try {
      event = JSON.parse(line.replace(/^\u001e/, ''));
    } catch {
      continue;
    }
    if (event.type !== 'user/message') continue;
    const data = event.data ?? {};
    const content = Array.isArray(data.content) ? data.content : [];
    const body = content.map((part) => (typeof part?.text === 'string' ? part.text : '')).join('');
    if (!body.includes('<loci-recall')) continue;
    results.recall += 1;
    const at = Number(event.at ?? data.at ?? 0);
    const after = Number.isFinite(at) && at >= CUTOVER;
    if (after) results.afterCutover += 1;
    const idOk = typeof data.id === 'string' && data.id !== '';
    if (!idOk) {
      results.missingId += 1;
      if (after) results.afterCutoverMissing += 1;
      offenders.push({
        file: path.split('sessions\\').pop(),
        seq: event.seq,
        at: at > 0 ? new Date(at).toISOString() : '(no timestamp)',
      });
    }
  }
}

console.log(`scanned ${results.total} session logs (${results.unreadable} unreadable)`);
console.log(`loci recall user/messages: ${results.recall}`);
console.log(`without an id:            ${results.missingId}`);
console.log(`written after 7.2.0 went live: ${results.afterCutover}`);
console.log(`  of those, without an id:     ${results.afterCutoverMissing}`);
if (offenders.length > 0) {
  console.log('\nfirst offenders:');
  for (const row of offenders.slice(0, 8)) console.log(`  ${row.file} seq ${row.seq} at ${row.at}`);
}
console.log(
  results.afterCutoverMissing > 0
    ? '\nSTILL CORRUPTING — new id-less recall events are being written.'
    : '\nno new id-less events after the cutover.',
);

// Did 7.2.1 actually write ids? Compare recall injections recorded in the audit against the recall messages
// present in the session logs, after the 7.2.1 install.
//
// Evidence rather than inference: the audit says an injection happened, the log says what was written to disk.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const INSTALLED_AT = Date.parse(process.argv[2] ?? '2026-11-18T13:26:00+08:00');
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function decodeFrames(path) {
  const buffer = readFileSync(path);
  const starts = [];
  let at = buffer.indexOf(MAGIC, 0);
  while (at >= 0) {
    starts.push(at);
    at = buffer.indexOf(MAGIC, at + 4);
  }
  const parts = [];
  for (let i = 0; i < starts.length; i += 1) {
    try {
      parts.push(zstdDecompressSync(buffer.subarray(starts[i], i + 1 < starts.length ? starts[i + 1] : buffer.length)));
    } catch {
      // Not a frame boundary.
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

// 1. What the audit says happened after the install.
const auditPath = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'audit.jsonl');
const injections = [];
for (const line of readFileSync(auditPath, 'utf8').split('\n')) {
  if (line.trim() === '') continue;
  let entry;
  try {
    entry = JSON.parse(line);
  } catch {
    continue;
  }
  const event = String(entry.event ?? '');
  const at = Number(entry.ts ?? entry.at ?? 0);
  if ((event === 'recall-slice' || event === 'recall') && at >= INSTALLED_AT) {
    injections.push({ at, event, session: String(entry.sessionId ?? '') });
  }
}
console.log(`recall injections after ${new Date(INSTALLED_AT).toISOString()}: ${injections.length}`);
for (const row of injections.slice(-5)) {
  console.log(`  ${new Date(row.at).toISOString().slice(11, 19)}  ${row.event}  ${row.session.slice(0, 16)}`);
}

// 2. What is actually on disk, across every log.
const ROOT = join(process.env.USERPROFILE, '.dsh', 'sessions');
function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name === 'session.v4.jsonl.zstd') out.push(path);
  }
  return out;
}

let withId = 0;
let withoutId = 0;
const bad = [];
for (const path of walk(ROOT)) {
  for (const line of decodeFrames(path).split('\n')) {
    if (line.trim() === '' || !line.includes('<loci-recall')) continue;
    let event;
    try {
      event = JSON.parse(line.replace(/^\u001e/, ''));
    } catch {
      continue;
    }
    if (event.type !== 'user/message') continue;
    const id = event.data?.id;
    if (typeof id === 'string' && id !== '') withId += 1;
    else {
      withoutId += 1;
      bad.push(`${path.split('sessions\\').pop()} seq ${event.seq}`);
    }
  }
}
console.log(`\nrecall messages on disk: ${withId + withoutId} · with an id ${withId} · without ${withoutId}`);
for (const row of bad) console.log(`  missing id: ${row}`);
console.log(
  injections.length > 0 && withoutId <= bad.length
    ? '\ninjections since the install produced no new id-less event.'
    : '\nno injection since the install, so this proves nothing yet.',
);

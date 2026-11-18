/**
 * Read one session log directly, by seq, without touching the search index.
 *
 * `session_event_search` has a 30 s budget and a cold index for old sessions blows it. The v4 log is a sequence
 * of independent zstd frames, one per append, so decoding means splitting on the magic number.
 *
 * Usage:
 *   node scripts/diag/session-read.mjs <session-id> --grep "<text>" [--context N]
 *   node scripts/diag/session-read.mjs <session-id> --seq <n> [--context N]
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ROOT = join(process.env.USERPROFILE, '.dsh', 'sessions');

const arg = (name, fallback) => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 && process.argv[index + 1] !== undefined ? process.argv[index + 1] : fallback;
};

const sessionId = process.argv[2];
if (typeof sessionId !== 'string') {
  console.error('usage: node session-read.mjs <session-id> [--grep text] [--seq n] [--context n]');
  process.exit(2);
}
const context = Number(arg('context', '2'));
const grep = arg('grep', null);
const seq = arg('seq', null);

function find(sessionId) {
  for (const workspace of readdirSync(ROOT)) {
    const path = join(ROOT, workspace, sessionId, 'session.v4.jsonl.zstd');
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Not in this workspace.
    }
  }
  return null;
}

function decode(path) {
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
      // A magic number inside compressed data; not a frame.
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

/** Plain text of a message-ish event, whatever shape it carries. */
function textOf(event) {
  const data = event.data ?? {};
  const source = data.message?.content ?? data.content ?? data.text ?? data.result ?? '';
  if (typeof source === 'string') return source;
  if (Array.isArray(source)) {
    return source
      .map((part) => (typeof part === 'string' ? part : (part?.text ?? part?.content ?? '')))
      .join('')
      .trim();
  }
  return JSON.stringify(source).slice(0, 200);
}

const path = find(sessionId);
if (path === null) {
  console.error(`session not found: ${sessionId}`);
  process.exit(1);
}
console.log(`log: ${path}`);
console.log(`bytes: ${statSync(path).size}`);

const events = [];
for (const line of decode(path).split('\n')) {
  if (line.trim() === '') continue;
  try {
    events.push(JSON.parse(line.replace(/^\u001e/, '')));
  } catch {
    // Skip an unparseable line rather than abandoning the log.
  }
}
const typed = events.filter((event) => typeof event.type === 'string' && event.type !== 'session');
console.log(`events: ${events.length} (typed ${typed.length})`);
const kinds = new Map();
for (const event of typed) kinds.set(event.type, (kinds.get(event.type) ?? 0) + 1);
console.log('types:', JSON.stringify([...kinds]));

// ---------------------------------------------------------------- locate

let hits = [];
if (grep !== null) {
  hits = typed.filter((event) => textOf(event).includes(grep));
  console.log(`\nmatches for ${JSON.stringify(grep)}: ${hits.length}`);
} else if (seq !== null) {
  hits = typed.filter((event) => String(event.seq) === String(seq));
  console.log(`\nevents at seq ${seq}: ${hits.length}`);
}

// ---------------------------------------------------------------- print with context

for (const hit of hits.slice(0, 3)) {
  const at = typed.indexOf(hit);
  console.log(`\n${'='.repeat(70)}\nMATCH at index ${at}, seq ${hit.seq}, type ${hit.type}\n`);
  for (let i = Math.max(0, at - context); i <= Math.min(typed.length - 1, at + context); i += 1) {
    const event = typed[i];
    const marker = i === at ? '>>>' : '   ';
    const text = textOf(event).replace(/\n{2,}/g, '\n').trim();
    console.log(`${marker} [${i}] seq ${event.seq} ${event.type}`);
    console.log(`    ${text.slice(0, 1200).replace(/\n/g, '\n    ')}`);
    console.log('');
  }
}

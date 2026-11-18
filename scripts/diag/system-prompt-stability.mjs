/**
 * Is the system prompt byte-stable between steps?
 *
 * A prefix cache only pays off while the bytes before the variable part stay identical. If the memory section
 * prints something that changes every step — a μ position, a count, a timestamp — then the whole prefix is
 * invalidated every turn and the cache never hits, no matter how short the section is.
 *
 * This measures it instead of arguing about it: take every `system/message` in a session, compare consecutive
 * pairs, and report the common prefix length, which is exactly what a cache could keep.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ROOT = join(process.env.USERPROFILE, '.dsh', 'sessions');
const sessionId = process.argv[2];
if (typeof sessionId !== 'string') {
  console.error('usage: node system-prompt-stability.mjs <session-id>');
  process.exit(2);
}

function find(id) {
  for (const workspace of readdirSync(ROOT)) {
    const path = join(ROOT, workspace, id, 'session.v4.jsonl.zstd');
    try {
      if (statSync(path).isFile()) return path;
    } catch {
      // Not here.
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
      // Not a frame.
    }
  }
  return Buffer.concat(parts).toString('utf8');
}

const textOf = (event) => {
  const data = event.data ?? {};
  const content = data.message?.content ?? data.content ?? data.text ?? '';
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join('');
  }
  return '';
};

const path = find(sessionId);
if (path === null) {
  console.error('session not found:', sessionId);
  process.exit(1);
}

const prompts = [];
for (const line of decode(path).split('\n')) {
  if (line.trim() === '') continue;
  let event;
  try {
    event = JSON.parse(line.replace(/^\u001e/, ''));
  } catch {
    continue;
  }
  if (event.type !== 'system/message') continue;
  const text = textOf(event);
  if (text.trim() === '') continue;
  prompts.push({ seq: event.seq, text });
}
console.log(`system prompts in the log: ${prompts.length}`);

const commonPrefix = (a, b) => {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
};

// Consecutive pairs, limited to the real turns (not the per-step repeats).
let pairs = 0;
let identical = 0;
const ratios = [];
let smallest = { ratio: 2, at: null };
for (let i = 1; i < prompts.length; i += 1) {
  const a = prompts[i - 1].text;
  const b = prompts[i].text;
  if (a.length < 2000 || b.length < 2000) continue;
  pairs += 1;
  if (a === b) {
    identical += 1;
    ratios.push(1);
    continue;
  }
  const shared = commonPrefix(a, b);
  const ratio = shared / Math.max(a.length, b.length);
  ratios.push(ratio);
  if (ratio < smallest.ratio) smallest = { ratio, at: prompts[i].seq, shared, length: b.length };
}

if (pairs === 0) {
  console.log('no comparable pairs (prompts too short)');
  process.exit(0);
}

ratios.sort((x, y) => x - y);
const median = ratios[Math.floor(ratios.length / 2)];
console.log(`comparable consecutive pairs: ${pairs}`);
console.log(`byte-identical:               ${identical} (${((identical / pairs) * 100).toFixed(1)}%)`);
console.log(`median common prefix ratio:   ${(median * 100).toFixed(1)}%`);
console.log(`worst common prefix:          seq ${smallest.at} · ${smallest.shared} of ${smallest.length} chars shared (${((smallest.shared / smallest.length) * 100).toFixed(1)}%)`);

// Show where the first difference lands, so the cause is visible rather than inferred.
for (let i = 1; i < prompts.length; i += 1) {
  const a = prompts[i - 1].text;
  const b = prompts[i].text;
  if (a.length < 2000 || b.length < 2000 || a === b) continue;
  const at = commonPrefix(a, b);
  console.log(`\nfirst divergence at char ${at} (seq ${prompts[i].seq}):`);
  console.log('  before …', JSON.stringify(a.slice(Math.max(0, at - 80), at)));
  console.log('  prev   →', JSON.stringify(a.slice(at, at + 120)));
  console.log('  next   →', JSON.stringify(b.slice(at, at + 120)));
  break;
}

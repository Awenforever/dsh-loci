/**
 * How much does the memory section itself change between steps?
 *
 * The whole system prompt is already unstable for reasons that are not this plugin's (plan mode, the skill
 * catalog, injected reminders), so measuring the whole prompt answers the wrong question. This extracts only the
 * `<loci-context>` fence from each step and compares consecutive copies.
 *
 * The question it settles: is the memory section stable enough to sit inside a cached prefix, or does it rewrite
 * itself every step?
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const ROOT = join(process.env.USERPROFILE, '.dsh', 'sessions');
const sessionId = process.argv[2];
if (typeof sessionId !== 'string') {
  console.error('usage: node loci-section-stability.mjs <session-id>');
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
      parts.push(zstdDecompressSync(buffer.subarray(starts[i], starts[i + 1] ?? buffer.length)));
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
  if (Array.isArray(content)) return content.map((part) => (typeof part === 'string' ? part : (part?.text ?? ''))).join('');
  return '';
};

const path = find(sessionId);
if (path === null) {
  console.error('session not found:', sessionId);
  process.exit(1);
}

const sections = [];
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
  // The fence is the section; everything before it belongs to the Host.
  const start = text.indexOf('<loci-context');
  if (start < 0) continue;
  const end = text.indexOf('</loci-context>', start);
  if (end < 0) continue;
  sections.push({ seq: event.seq, section: text.slice(start, end + '</loci-context>'.length) });
}

console.log(`steps carrying a loci section: ${sections.length}`);
if (sections.length < 2) {
  console.log('not enough steps to compare');
  process.exit(0);
}

const commonPrefix = (a, b) => {
  const limit = Math.min(a.length, b.length);
  let i = 0;
  while (i < limit && a[i] === b[i]) i += 1;
  return i;
};

let identical = 0;
const ratios = [];
for (let i = 1; i < sections.length; i += 1) {
  const a = sections[i - 1].section;
  const b = sections[i].section;
  if (a === b) {
    identical += 1;
    ratios.push(1);
    continue;
  }
  ratios.push(commonPrefix(a, b) / Math.max(a.length, b.length));
}
const pairs = sections.length - 1;
ratios.sort((x, y) => x - y);
console.log(`consecutive pairs:          ${pairs}`);
console.log(`byte-identical:             ${identical} (${((identical / pairs) * 100).toFixed(1)}%)`);
console.log(`median common prefix:       ${(ratios[Math.floor(ratios.length / 2)] * 100).toFixed(1)}%`);
console.log(`section length:             ${sections[0].section.length} chars (first seen)`);

// Where does the first difference land? That names the changing field.
for (let i = 1; i < sections.length; i += 1) {
  const a = sections[i - 1].section;
  const b = sections[i].section;
  if (a === b) continue;
  const at = commonPrefix(a, b);
  console.log(`\nfirst divergence at char ${at} (seq ${sections[i].seq}):`);
  console.log('  prev →', JSON.stringify(a.slice(at, at + 100)));
  console.log('  next →', JSON.stringify(b.slice(at, at + 100)));
  break;
}

// How many distinct section texts are there, and how many μ values appear?
const distinct = new Set(sections.map((row) => row.section));
const muValues = new Set();
for (const row of sections) {
  for (const match of row.section.matchAll(/[−+-]?\d+(?:\.\d+)? μ/g)) muValues.add(match[0]);
}
console.log(`\ndistinct section texts: ${distinct.size} of ${sections.length} steps`);
console.log(`distinct μ strings printed: ${muValues.size}`);

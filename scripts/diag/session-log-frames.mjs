// An append-only zstd log is a sequence of independent frames. Both `zstdDecompressSync` and a streaming
// decompressor stop after the first, so the file "decodes" to its header alone. Split on the zstd magic number
// and decode each frame.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** Byte offsets of every frame start. */
function frameStarts(buffer) {
  const starts = [];
  let at = buffer.indexOf(MAGIC, 0);
  while (at >= 0) {
    starts.push(at);
    at = buffer.indexOf(MAGIC, at + 4);
  }
  return starts;
}

function decodeAll(path) {
  const buffer = readFileSync(path);
  const starts = frameStarts(buffer);
  const parts = [];
  for (let i = 0; i < starts.length; i += 1) {
    const slice = buffer.subarray(starts[i], i + 1 < starts.length ? starts[i + 1] : buffer.length);
    try {
      parts.push(zstdDecompressSync(slice));
    } catch {
      // A magic number can occur inside compressed data; a frame that will not decode is not one.
    }
  }
  return { text: Buffer.concat(parts).toString('utf8'), frames: starts.length };
}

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

const files = walk(ROOT);
let logs = 0;
let recall = 0;
let missingId = 0;
const offenders = [];

for (const path of files) {
  const { text } = decodeAll(path);
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  if (lines.length > 1) logs += 1;
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line.replace(/^\u001e/, ''));
    } catch {
      continue;
    }
    if (event.type !== 'user/message') continue;
    if (!line.includes('<loci-recall')) continue;
    recall += 1;
    const id = event.data?.id;
    if (typeof id !== 'string' || id === '') {
      missingId += 1;
      offenders.push({ path: path.split('sessions\\').pop(), seq: event.seq });
    }
  }
}

console.log(`logs with events: ${logs} / ${files.length}`);
console.log(`loci recall user/messages: ${recall}`);
console.log(`without an id: ${missingId}`);
for (const row of offenders.slice(0, 8)) console.log(`  ${row.path} seq ${row.seq}`);
console.log(missingId > 0 ? '\nSTILL BROKEN — id-less recall events exist on disk.' : '\nevery recall event on disk carries an id.');

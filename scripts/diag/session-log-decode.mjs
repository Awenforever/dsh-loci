// Decode an append-only zstd log: every append is its own frame, and a one-shot decompress returns only the
// first. Streaming handles the rest.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { createZstdDecompress } from 'node:zlib';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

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

async function decode(path) {
  const chunks = [];
  const source = Readable.from([readFileSync(path)]);
  const sink = new (await import('node:stream')).Writable({
    write(chunk, _encoding, callback) {
      chunks.push(chunk);
      callback();
    },
  });
  await pipeline(source, createZstdDecompress(), sink);
  return Buffer.concat(chunks).toString('utf8');
}

// Start with the session this process is running in: it is guaranteed to have events.
const files = walk(ROOT).sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs);
console.log('newest:', files[0]);

for (const path of files.slice(0, 3)) {
  let text;
  try {
    text = await decode(path);
  } catch (error) {
    console.log(`\n${path}\n  decode failed: ${error.message}`);
    continue;
  }
  const lines = text.split('\n').filter((line) => line.trim() !== '');
  const types = new Map();
  let recalls = 0;
  let recallsWithoutId = 0;
  for (const line of lines) {
    let event;
    try {
      event = JSON.parse(line.replace(/^\u001e/, ''));
    } catch {
      continue;
    }
    types.set(event.type, (types.get(event.type) ?? 0) + 1);
    if (!JSON.stringify(event).includes('<loci-recall')) continue;
    recalls += 1;
    const id = event.data?.id;
    if (typeof id !== 'string' || id === '') recallsWithoutId += 1;
  }
  console.log(`\n${path.split('sessions\\').pop()}`);
  console.log(`  lines ${lines.length} · types ${JSON.stringify([...types].slice(0, 6))}`);
  console.log(`  recall events ${recalls} · without id ${recallsWithoutId}`);
}

// Dump the shape of user/message events so the audit stops guessing at field names.
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const ROOT = join(process.env.USERPROFILE, '.dsh', 'sessions');
const walk = (dir) => {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name === 'session.v4.jsonl.zstd') out.push(path);
  }
  return out;
};

const files = walk(ROOT).sort((a, b) => statSync(b).size - statSync(a).size);
console.log('largest log:', files[0], statSync(files[0]).size, 'bytes');

const text = zstdDecompressSync(readFileSync(files[0])).toString('utf8');
const lines = text.split('\n').filter((line) => line.trim() !== '');
console.log('lines:', lines.length);

const doc = JSON.parse(lines[0].replace(/^\u001e/, ''));
console.log('top-level keys:', Object.keys(doc));
for (const key of Object.keys(doc)) {
  const value = doc[key];
  const kind = Array.isArray(value) ? `array(${value.length})` : typeof value;
  console.log(`  ${key}: ${kind}`);
}

// The events array is what a loader validates.
const events = doc.events ?? doc.data?.events;
if (Array.isArray(events)) {
  console.log('\nevents:', events.length);
  const types = new Map();
  for (const event of events) types.set(event.type, (types.get(event.type) ?? 0) + 1);
  console.log('types:', JSON.stringify([...types]));
  const firstUser = events.find((event) => event.type === 'user/message');
  if (firstUser) {
    console.log('\nfirst user/message:');
    console.log('  keys:', Object.keys(firstUser));
    console.log('  data keys:', Object.keys(firstUser.data ?? {}));
    console.log('  has id:', typeof firstUser.data?.id === 'string' && firstUser.data.id !== '');
    console.log('  sample:', JSON.stringify(firstUser).slice(0, 400));
  }
  const recalls = events.filter((event) => JSON.stringify(event).includes('<loci-recall'));
  console.log('\nevents mentioning a recall block:', recalls.length);
  for (const event of recalls.slice(0, 3)) {
    console.log(`  type=${event.type} id=${JSON.stringify(event.data?.id ?? null)} seq=${event.seq}`);
  }
} else {
  console.log('\nno events array found; keys are', Object.keys(doc));
  console.log('sample (first 400):', text.slice(0, 400));
}

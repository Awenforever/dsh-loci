import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { zstdCompressSync } from 'node:zlib';
import { firstEventOf, createSessionMetaReader, createDescendantReader } from '../../src/host/session-meta.js';

/**
 * Round 317 (8.6.262) — the session-header reader takes the first frame's end from the frame's own header, not from the
 * next 4-byte zstd magic in the file.
 *
 * Observed on the 8.6.261 source (temporary probe, real zstdCompressSync frames): a first frame whose payload is the
 * header JSON line followed by randomBytes(200) + magic + randomBytes(400) has the magic at compressed offsets
 * [0, 355, 780] (355 inside the frame). firstEventOf() sliced at 355, the truncated slice decoded to nothing usable, and
 * firstEventOf -> null; createSessionMetaReader -> null (missing parentSession / origin / delegationDepth / cwd) and
 * createDescendantReader('parent-317') -> [] even though zstdDecompressSync of the whole first frame reads the header
 * line correctly.
 *
 * Fix (comment notes 8.6.262 / round 317; src/host/session-meta.js + exporting frameEndAt from src/host/session-title.js):
 * firstEventOf uses frameEndAt(buffer, 0) — the same frame-header walk introduced for session titles in 8.6.259 — and
 * falls back to the old split only when the buffer does not start with a well-formed frame.
 */
const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const magicOffsets = (buf) => {
  const out = [];
  let at = buf.indexOf(MAGIC, 0);
  while (at !== -1) {
    out.push(at);
    at = buf.indexOf(MAGIC, at + MAGIC.length);
  }
  return out;
};
const header = (overrides = {}) => ({
  type: 'session',
  id: 'session-child-317',
  parentSession: 'session-parent-317',
  origin: 'subagent',
  delegationDepth: 1,
  ...overrides,
});
const headerLine = (value) => Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
/** A real zstd frame whose payload starts with the header line and later carries the magic bytes in a raw block. */
const falseMagicHeaderFrame = (value) => {
  const payload = Buffer.concat([headerLine(value), randomBytes(200), MAGIC, randomBytes(400), Buffer.from('\n')]);
  return zstdCompressSync(payload);
};
const titleFrame = (title) =>
  zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'session/title', seq: 2, data: { title } })}\n`, 'utf8'));

test('r317: firstEventOf reads the header when the first frame contains the magic bytes inside its payload', () => {
  const value = header({ cwd: 'C:/work/r317' });
  const first = falseMagicHeaderFrame(value);
  const file = Buffer.concat([first, titleFrame('child title')]);
  const offsets = magicOffsets(file);
  assert.ok(offsets.length >= 3 && offsets[1] > 4 && offsets[1] < first.length, `fixture: magic inside the first frame, got ${offsets} (first frame ${first.length} B)`);
  const parsed = firstEventOf(file);
  assert.ok(parsed !== null, 'the header is found, not null');
  assert.equal(parsed.type, 'session');
  assert.equal(parsed.id, value.id);
  assert.equal(parsed.parentSession, value.parentSession);
  assert.equal(parsed.origin, value.origin);
  assert.equal(parsed.delegationDepth, value.delegationDepth);
  assert.equal(parsed.cwd, 'C:/work/r317');
  // A single-frame log (no second frame) behaves the same.
  assert.equal(firstEventOf(first)?.parentSession, value.parentSession);
  // And an ordinary small header frame still parses.
  assert.equal(firstEventOf(zstdCompressSync(headerLine(header({ id: 'session-plain-1', parentSession: null }))))?.id, 'session-plain-1');
});

test('r317: createSessionMetaReader and createDescendantReader see a child whose header frame contains the magic', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r317-meta-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  const dir = join(sessions, '--ws--', 'session-child-317');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'session.v4.jsonl.zstd'), Buffer.concat([falseMagicHeaderFrame(header({ cwd: home })), titleFrame('child title')]));
  const read = createSessionMetaReader(sessions);
  const meta = read('session-child-317');
  assert.ok(meta !== null, 'the meta reader is not null');
  assert.equal(meta.parentSession, 'parent-317', 'the session- prefix is stripped');
  assert.equal(meta.origin, 'subagent');
  assert.equal(meta.delegationDepth, 1);
  assert.equal(meta.cwd, home);
  assert.deepEqual(read('child-317'), meta, 'bare and prefixed ids resolve to the cached meta');
  const descendants = createDescendantReader(sessions);
  assert.deepEqual(descendants('parent-317'), ['child-317']);
  assert.deepEqual(descendants('session-parent-317'), ['child-317']);
  assert.deepEqual(descendants('no-such-parent'), []);
});

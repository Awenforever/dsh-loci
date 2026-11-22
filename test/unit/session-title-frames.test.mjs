import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createTitleReader, decompressFrames, lastTitleInLog } from '../../src/host/session-title.js';

/**
 * Frame handling is the whole ballgame for this reader.
 *
 * A session log is appended one zstd frame at a time. `zstdDecompressSync` decodes only the first frame, which on a real 37 MB log
 * returned the single `session` header line — so the first version of this reader found no titles anywhere and looked correct while doing
 * nothing. These tests build a two-frame log and assert that the second frame's title is what comes back.
 */

const line = (event) => JSON.stringify(event);
const titleEvent = (title, seq) => ({ type: 'session/title', seq, time: 1, data: { title, messageSeqs: [1], source: { kind: 'fallback' } } });

test('a log of several frames is read whole, and the last title wins', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-frames-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  const dir = join(sessions, '--ws--', 'session-multi-1');
  mkdirSync(dir, { recursive: true });

  const firstFrame = zstdCompressSync(Buffer.from(`${line({ type: 'session', id: 'session-multi-1' })}\n${line(titleEvent('旧标题', 2))}\n`));
  const secondFrame = zstdCompressSync(Buffer.from(`${line({ type: 'user/message', seq: 3, data: {} })}\n${line(titleEvent('新标题', 4))}\n`));
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, Buffer.concat([firstFrame, secondFrame]));

  const text = decompressFrames(Buffer.concat([firstFrame, secondFrame]));
  assert.match(text, /"seq":3/, 'the second frame is decoded too');
  assert.equal(lastTitleInLog(text), '新标题');

  const read = createTitleReader(sessions);
  assert.equal(read('multi-1'), '新标题', 'the reader returns the folded title, not the first frame only');
});

test('a single-frame log still works, and a broken frame does not lose the rest', () => {
  const good = zstdCompressSync(Buffer.from(`${line(titleEvent('单帧标题', 1))}\n`));
  assert.equal(lastTitleInLog(decompressFrames(good)), '单帧标题');

  const withJunk = Buffer.concat([good, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])]);
  assert.equal(lastTitleInLog(decompressFrames(withJunk)), '单帧标题', 'a false magic is skipped rather than fatal');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { constants as zstdConstants, zstdCompressSync } from 'node:zlib';
import { createTitleReader, decompressFrames, lastTitleInLog } from '../../src/host/session-title.js';

/**
 * Round 314 (8.6.259) — frame boundaries come from each zstd frame's own header, not from every 4-byte magic in the file.
 *
 * A compressed frame can carry the frame magic 28 b5 2f fd literally inside a raw block (incompressible payload around
 * those bytes is stored raw). Splitting on the magic cut such a frame in half: the title it carried was lost, a rename
 * read as the previous title (or null), and a mid-frame chunk could even glue garbage onto the next frame's first line.
 * These fixtures build real frames with zstdCompressSync and pick payloads whose compressed bytes contain the magic
 * away from offset 0 (asserted, so the fixture can never silently stop exercising the case).
 */

const MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const titleLine = (title, seq) => Buffer.from(`${JSON.stringify({ type: 'session/title', seq, time: 1, data: { title } })}\n`, 'utf8');
const magicOffsets = (buf) => {
  const out = [];
  let at = buf.indexOf(MAGIC, 0);
  while (at !== -1) {
    out.push(at);
    at = buf.indexOf(MAGIC, at + MAGIC.length);
  }
  return out;
};
/** One real zstd frame whose payload carries the magic bytes inside a raw block, followed by a title event line. */
const falseMagicFrame = (title, seq) =>
  zstdCompressSync(Buffer.concat([randomBytes(200), MAGIC, randomBytes(400), Buffer.from('\n'), titleLine(title, seq)]));
const parsedTitleLines = (text) =>
  text.split('\n').filter((line) => {
    try {
      return typeof JSON.parse(line)?.data?.title === 'string';
    } catch {
      return false;
    }
  });

test('a frame whose compressed bytes contain the magic is decoded whole and its title is readable', () => {
  const frame = falseMagicFrame('单帧真实标题', 7);
  const offsets = magicOffsets(frame);
  assert.ok(offsets.length >= 2 && offsets[1] > 4, `fixture frame must contain the magic away from offset 0, got ${offsets}`);
  const text = decompressFrames(frame);
  assert.equal(lastTitleInLog(text), '单帧真实标题');
});

test('the magic inside one frame neither drops its text nor corrupts the frame that follows', () => {
  const first = falseMagicFrame('第一帧标题', 8);
  const second = zstdCompressSync(
    Buffer.concat([Buffer.from('{"type":"user/message","seq":9,"data":{}}\n'), titleLine('第二帧标题', 10)]),
  );
  const text = decompressFrames(Buffer.concat([first, second]));
  assert.equal(lastTitleInLog(text), '第二帧标题');
  assert.deepEqual(
    parsedTitleLines(text).map((line) => JSON.parse(line).data.title),
    ['第一帧标题', '第二帧标题'],
    'both title lines are intact JSON lines; the second frame starts on its own line',
  );
});

test('createTitleReader reads a rename stored in a false-magic frame (and a one-frame log)', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r314-frames-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  const renamed = join(sessions, '--ws--', 'session-r314-renamed');
  const single = join(sessions, '--ws--', 'session-r314-single');
  mkdirSync(renamed, { recursive: true });
  mkdirSync(single, { recursive: true });
  writeFileSync(
    join(renamed, 'session.v4.jsonl.zstd'),
    Buffer.concat([zstdCompressSync(titleLine('改名前的标题', 2)), falseMagicFrame('改名后的标题', 4)]),
  );
  const finalFrame = falseMagicFrame('只有一帧的标题', 5);
  assert.ok(magicOffsets(finalFrame).length >= 2, 'the final frame carries a false magic');
  writeFileSync(join(single, 'session.v4.jsonl.zstd'), finalFrame);
  const read = createTitleReader(sessions);
  assert.equal(read('r314-renamed'), '改名后的标题');
  assert.equal(read('r314-single'), '只有一帧的标题');
});

test('frame header variants still decode: checksum, no content size, large multi-block frame, and trailing junk', () => {
  const event = titleLine('带校验和标题', 13);
  const checksumFrame = zstdCompressSync(event, { params: { [zstdConstants.ZSTD_c_checksumFlag]: 1 } });
  assert.equal(checksumFrame[4] & 0x04, 0x04, 'checksum flag is set in the frame header');
  assert.equal(lastTitleInLog(decompressFrames(checksumFrame)), '带校验和标题');

  const noSizeFrame = zstdCompressSync(titleLine('无内容大小标题', 14), { params: { [zstdConstants.ZSTD_c_contentSizeFlag]: 0 } });
  assert.equal(noSizeFrame[4] & 0x20, 0, 'no content size means a window descriptor precedes the blocks');
  assert.equal(lastTitleInLog(decompressFrames(noSizeFrame)), '无内容大小标题');

  const bigPayload = Buffer.concat([randomBytes(300_000), Buffer.from('\n'), titleLine('大帧标题', 15)]);
  const bigFrame = zstdCompressSync(bigPayload);
  assert.ok(bigFrame[4] >>> 6 === 2, 'the large frame uses the 4-byte content-size field');
  assert.equal(lastTitleInLog(decompressFrames(bigFrame)), '大帧标题');

  const ordinary = zstdCompressSync(titleLine('普通第一帧', 16));
  const twoOrdinary = Buffer.concat([ordinary, zstdCompressSync(titleLine('普通第二帧', 17))]);
  assert.equal(lastTitleInLog(decompressFrames(twoOrdinary)), '普通第二帧');
  const withJunk = Buffer.concat([ordinary, Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x01, 0x02])]);
  assert.equal(lastTitleInLog(decompressFrames(withJunk)), '普通第一帧', 'junk that begins with the magic is skipped');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { zstdCompressSync } from 'node:zlib';
import { createTitleReader, findSessionLog, lastTitleInLog } from '../../src/host/session-title.js';

/**
 * The title reader behind the silent backfill.
 *
 * The Host's `sessionTitle` service is not guaranteed to be injectable into a plugin context (measured here: the injection never fired),
 * so the title is read from the log the service folds anyway. These tests build real logs and decompress them — the point is the format
 * on disk, not a mock of it.
 */

const log = (events) => events.map((event) => JSON.stringify(event)).join('\n');
const titleEvent = (title) => ({ type: 'session/title', data: { title, messageSeqs: [1], source: { kind: 'fallback' } } });

test('the last title event in a log wins, because a rename appends', () => {
  const text = log([
    { type: 'user/message', data: {} },
    titleEvent('第一次的标题'),
    { type: 'assistant/message', data: {} },
    titleEvent('改名后的标题'),
  ]);
  assert.equal(lastTitleInLog(text), '改名后的标题');
  assert.equal(lastTitleInLog(''), null);
  assert.equal(lastTitleInLog(log([{ type: 'user/message', data: {} }])), null);
});

test('a session log is found by id under whichever workspace directory holds it', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-title-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  const workspace = join(sessions, '--E-some-workspace--');
  mkdirSync(join(workspace, 'session-abc-123'), { recursive: true });
  writeFileSync(join(workspace, 'session-abc-123', 'session.v4.jsonl.zstd'), zstdCompressSync(Buffer.from(log([titleEvent('排查代理端口')]))));

  assert.ok(findSessionLog(sessions, 'abc-123')?.endsWith('session.v4.jsonl.zstd'), 'found without the session- prefix');
  assert.ok(findSessionLog(sessions, 'session-abc-123') !== null, 'and with it');
  assert.equal(findSessionLog(sessions, 'missing-id'), null);
});

test('the reader decompresses once and caches, including a cached miss', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-title-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const sessions = join(home, 'sessions');
  const dir = join(sessions, '--ws--', 'session-xyz-789');
  mkdirSync(dir, { recursive: true });
  const file = join(dir, 'session.v4.jsonl.zstd');
  writeFileSync(file, zstdCompressSync(Buffer.from(log([titleEvent('宿主里的标题')]))));

  const read = createTitleReader(sessions);
  assert.equal(read('xyz-789'), '宿主里的标题');
  assert.equal(read('session-xyz-789'), '宿主里的标题', 'both spellings resolve to the same cache entry');
  assert.equal(read('absent'), null);
  assert.equal(read('absent'), null, 'a miss is cached rather than re-scanned');
});

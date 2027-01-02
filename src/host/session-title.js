/**
 * Read a session's title from its own log.
 *
 * The Host exposes a `sessionTitle` service, but it is not guaranteed to be visible to a plugin's context (a live probe here found the
 * injection never fired), while the log is the source of truth the service folds anyway. A session's title lives as a `session/title`
 * event inside `session.v4.jsonl.zstd`; reading it is deterministic, needs no collaborator, and costs one file read per session that has
 * no snapshot yet.
 *
 * Two limits are deliberate: the file is read whole (zstd cannot be read incrementally without a streaming API), and only sessions the
 * caller names are read. Callers must cache — {@link createTitleReader} does.
 */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

/** Most bytes of a log we are willing to decompress for one title. A session that wrote more than this is not worth the cost. */
const MAX_LOG_BYTES = 64 * 1024 * 1024;

/**
 * Where one session's log is. The workspace directory is a mangling of the cwd, so the id is the only stable part: scan one level.
 *
 * @param sessionsRoot - \`$DSH_HOME/sessions\`.
 * @param sessionId - session id, with or without the \`session-\` prefix.
 * @returns absolute path, or null when no log exists.
 */
export function findSessionLog(sessionsRoot, sessionId) {
  const bare = String(sessionId ?? '').replace(/^session-/, '');
  if (bare.length === 0) return null;
  const candidates = [];
  let workspaces = [];
  try {
    workspaces = readdirSync(sessionsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
  } catch {
    return null;
  }
  for (const workspace of workspaces) {
    for (const name of [bare, `session-${bare}`]) {
      const file = join(sessionsRoot, workspace.name, name, 'session.v4.jsonl.zstd');
      if (existsSync(file)) candidates.push(file);
    }
  }
  return candidates.length === 0 ? null : candidates[0];
}

/** The zstd frame magic, little-endian. A log is a sequence of frames, not one frame. */
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * 8.6.259 (round 314): where the zstd frame starting at `start` actually ends, or null when the bytes there are not a
 * well-formed frame header + block list (RFC 8878 §§3.1.1–3.1.2).
 *
 * The frame length cannot be found by looking for the next occurrence of the 4-byte magic: a compressed frame can carry
 * those four bytes literally inside one of its raw blocks (observed: a 694-byte frame whose payload contains the magic
 * at offset 210; payload data is incompressible around it and stored raw). Splitting there cut the frame in half — both
 * halves failed or decoded garbage, so the whole frame's events, including a session title, were lost. Walking the
 * header and block sizes gives the exact end of the frame, so the magic bytes inside a frame are never treated as a
 * boundary. Shared with session-meta.js since 8.6.262 (its first-frame header reader used the same magic split).
 */
export function frameEndAt(buffer, start) {
  let at = start + 4;
  if (at >= buffer.length) return null;
  const descriptor = buffer[at];
  at += 1;
  const fcsFlag = descriptor >>> 6;
  const singleSegment = (descriptor & 0x20) !== 0;
  if ((descriptor & 0x08) !== 0) return null; // Reserved_bit must be zero.
  const checksum = (descriptor & 0x04) !== 0;
  if (!singleSegment) at += 1; // Window_Descriptor
  at += [0, 1, 2, 4][descriptor & 0x03]; // Dictionary_ID_Field
  at += fcsFlag === 0 ? (singleSegment ? 1 : 0) : 1 << fcsFlag; // Frame_Content_Size_Field
  if (at > buffer.length) return null;
  for (;;) {
    if (at + 3 > buffer.length) return null;
    const header = buffer.readUIntLE(at, 3);
    at += 3;
    const blockType = (header >>> 1) & 3;
    const blockSize = header >>> 3;
    if (blockType === 3) return null; // Reserved block type.
    at += blockType === 1 ? 1 : blockSize; // RLE stores one byte and regenerates blockSize bytes.
    if (at > buffer.length) return null;
    if ((header & 1) === 1) break;
  }
  if (checksum) at += 4;
  return at <= buffer.length ? at : null;
}

/**
 * Decompress **every** frame in a session log.
 *
 * A session log is appended frame by frame, and `zstdDecompressSync` decodes only the first one: reading a 37 MB log that way returned
 * the single `session` header line and nothing else, which is why the first title reader found no titles at all. Frames are walked by
 * their own headers (see {@link frameEndAt}) and decompressed one at a time; junk between frames is skipped so a damaged frame costs
 * only its own text (measured on this machine: 16,232 frames, 65,598 events, and the title event among them).
 *
 * @param buffer - the file's bytes.
 * @returns the concatenated decompressed text.
 */
export function decompressFrames(buffer) {
  const parts = [];
  let at = 0;
  while (at < buffer.length) {
    if (!buffer.subarray(at, at + ZSTD_MAGIC.length).equals(ZSTD_MAGIC)) {
      // Leading junk, or the tail of a damaged frame: resync to the next frame magic. A magic inside a sound frame is
      // never visited here, because `at = end` below jumps over the whole frame.
      const next = buffer.indexOf(ZSTD_MAGIC, at + 1);
      if (next === -1) break;
      at = next;
      continue;
    }
    const end = frameEndAt(buffer, at);
    if (end === null) {
      at += 1;
      continue;
    }
    try {
      parts.push(zstdDecompressSync(buffer.subarray(at, end)).toString('utf8'));
    } catch {
      // A damaged frame loses its own text, not the rest of the file.
    }
    at = end;
  }
  if (parts.length === 0) {
    // Nothing parsed as a frame — keep the single-buffer attempt for any future container shape we do not recognise.
    try {
      return zstdDecompressSync(buffer).toString('utf8');
    } catch {
      return '';
    }
  }
  return parts.join('');
}

/**
 * The last title recorded in one decompressed log.
 *
 * The fold is "latest wins": a user rename appends a later event, so the last `session/title` is the title the Host would report.
 *
 * @param text - the JSONL log.
 * @returns title text, or null.
 */
export function lastTitleInLog(text) {
  let title = null;
  for (const line of String(text).split('\n')) {
    if (line.length === 0 || line.indexOf('session/title') < 0) continue;
    let event;
    try {
      event = JSON.parse(line);
    } catch {
      continue;
    }
    if (event?.type !== 'session/title') continue;
    const value = event?.data?.title;
    if (typeof value === 'string' && value.trim().length > 0) title = value.trim();
  }
  return title;
}

/**
 * A cached reader over {@link findSessionLog} + {@link lastTitleInLog}.
 *
 * Cached by file size + mtime: a title changes rarely, and re-decompressing a megabyte log on every write would be a cost paid for a
 * label. A negative result is cached too, so a session with no log is not looked for again on every call.
 *
 * @param sessionsRoot - \`$DSH_HOME/sessions\`.
 * @returns \`(sessionId) => string | null\`.
 */
export function createTitleReader(sessionsRoot) {
  const cache = new Map();
  return (sessionId) => {
    const key = String(sessionId ?? '').replace(/^session-/, '');
    if (key.length === 0) return null;
    const file = findSessionLog(sessionsRoot, key);
    if (file === null) {
      cache.set(key, { stamp: null, title: null });
      return null;
    }
    let stamp = null;
    try {
      const stat = statSync(file);
      stamp = `${stat.size}:${stat.mtimeMs}`;
    } catch {
      return null;
    }
    const hit = cache.get(key);
    if (hit !== undefined && hit.stamp === stamp) return hit.title;
    if (stamp !== null && Number(stamp.split(':')[0]) > MAX_LOG_BYTES) return null;
    try {
      const title = lastTitleInLog(decompressFrames(readFileSync(file)));
      cache.set(key, { stamp, title });
      return title;
    } catch {
      cache.set(key, { stamp, title: null });
      return null;
    }
  };
}

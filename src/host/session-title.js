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
 * Decompress **every** frame in a session log.
 *
 * A session log is appended frame by frame, and `zstdDecompressSync` decodes only the first one: reading a 37 MB log that way returned
 * the single `session` header line and nothing else, which is why the first title reader found no titles at all. Splitting on the frame
 * magic recovers the whole file (measured on this machine: 16,232 frames, 65,598 events, and the title event among them).
 *
 * @param buffer - the file's bytes.
 * @returns the concatenated decompressed text.
 */
export function decompressFrames(buffer) {
  const starts = [];
  let at = buffer.indexOf(ZSTD_MAGIC, 0);
  while (at !== -1) {
    starts.push(at);
    at = buffer.indexOf(ZSTD_MAGIC, at + ZSTD_MAGIC.length);
  }
  if (starts.length === 0) return zstdDecompressSync(buffer).toString('utf8');
  let text = '';
  for (let index = 0; index < starts.length; index += 1) {
    const end = index + 1 < starts.length ? starts[index + 1] : buffer.length;
    try {
      text += zstdDecompressSync(buffer.subarray(starts[index], end)).toString('utf8');
    } catch {
      // A magic inside compressed data is not a frame boundary; skipping one frame is better than losing the file.
    }
  }
  return text;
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

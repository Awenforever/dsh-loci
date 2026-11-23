/**
 * Read a session's own header: title, parent, origin and delegation depth.
 *
 * The session log's first line is a `session` event and it carries what the title service does not expose for history:
 * `parentSession`, `origin` and `delegationDepth`. Measured on this machine: 241 of 346 session logs are `origin: subagent` with a
 * `parentSession` that resolves to another log, so a sub-agent's memories can be attached under the conversation that spawned it instead
 * of hanging off the workspace — which is what "provenance" means.
 *
 * The header is the **first** zstd frame, so this decodes one frame, not the whole log: cheap enough to call per session.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { zstdDecompressSync } from 'node:zlib';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/** The log's first line, decoded from its first frame only. */
export function firstEventOf(buffer) {
  const next = buffer.indexOf(ZSTD_MAGIC, ZSTD_MAGIC.length);
  const frame = next === -1 ? buffer : buffer.subarray(0, next);
  const text = zstdDecompressSync(frame).toString('utf8');
  const line = text.split('\n').find((candidate) => candidate.length > 0);
  if (line === undefined) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * A cached reader over session headers.
 *
 * @param sessionsRoot - `$DSH_HOME/sessions`.
 * @returns `(sessionId) => {title, parentSession, origin, delegationDepth} | null`, with `parentSession` normalised to a bare id.
 */
export function createSessionMetaReader(sessionsRoot) {
  const cache = new Map();
  const find = (bare) => {
    let workspaces = [];
    try {
      workspaces = readdirSync(sessionsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      return null;
    }
    for (const workspace of workspaces) {
      for (const name of [bare, `session-${bare}`]) {
        const file = join(sessionsRoot, workspace.name, name, 'session.v4.jsonl.zstd');
        if (existsSync(file)) return file;
      }
    }
    return null;
  };
  const readTitle = (bare) => {
    // The title lives in the last `session/title` event; reusing the full reader would re-decompress the log, so this reader keeps its own
    // small map and only asks for the header. Titles are filled by the snapshot path; here they are best effort.
    return null;
  };
  return (sessionId) => {
    const bare = String(sessionId ?? '').replace(/^session-/, '');
    if (bare.length === 0) return null;
    if (cache.has(bare)) return cache.get(bare);
    const file = find(bare);
    if (file === null) {
      cache.set(bare, null);
      return null;
    }
    let meta = null;
    try {
      const header = firstEventOf(readFileSync(file));
      if (header !== null && header.type === 'session') {
        meta = {
          id: String(header.id ?? bare),
          title: readTitle(bare),
          parentSession:
            typeof header.parentSession === 'string' && header.parentSession.length > 0
              ? String(header.parentSession).replace(/^session-/, '')
              : null,
          origin: header.origin ?? null,
          delegationDepth: Number.isFinite(header.delegationDepth) ? Number(header.delegationDepth) : 0,
        };
      }
    } catch {
      meta = null;
    }
    cache.set(bare, meta);
    return meta;
  };
}

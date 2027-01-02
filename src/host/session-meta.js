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
import { frameEndAt } from './session-title.js';

const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

/**
 * The log's first line, decoded from its first frame only.
 *
 * 8.6.262 (round 317): the frame's end comes from its own header and block sizes (frameEndAt, shared with the
 * session-title reader since 8.6.259). The old `indexOf(ZSTD_MAGIC, 4)` cut the first frame at the first 4-byte
 * magic inside its compressed payload (an incompressible raw block, or by chance in a compressed block) — so the
 * truncated slice failed to decode and the session's parentSession / origin / delegationDepth / cwd were cached as
 * null, and createDescendantReader missed the child. Only a buffer that does not start with a well-formed frame
 * falls back to the old split (unknown container shape).
 */
export function firstEventOf(buffer) {
  let end = frameEndAt(buffer, 0);
  if (end === null) {
    const next = buffer.indexOf(ZSTD_MAGIC, ZSTD_MAGIC.length);
    end = next === -1 ? buffer.length : next;
  }
  const frame = buffer.subarray(0, end);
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
          // The directory the session was created in: lets a panel route resolve the read set for the
          // session the user is viewing even when that session is not currently assembling a prompt.
          cwd: typeof header.cwd === 'string' && header.cwd.length > 0 ? header.cwd : null,
        };
      }
    } catch {
      meta = null;
    }
    cache.set(bare, meta);
    return meta;
  };
}

/**
 * The session tree, built once from the logs' headers.
 *
 * Only the first frame of each log is read (the header), so a few hundred sessions cost a few hundred small decompressions. The result serves
 * two callers: nesting sub-agent sessions in the tree, and letting a conversation read what the sessions it spawned recorded.
 *
 * @param sessionsRoot - `$DSH_HOME/sessions`.
 * @returns `(sessionId) => string[]` — the bare ids of every descendant, breadth first, without the session itself.
 */
export function createDescendantReader(sessionsRoot) {
  // 8.6.266 (round 321): the tree used to be scanned once and frozen behind a `scanned` flag, so a sub-agent session
  // created after the first call was never a descendant: the parent's read set kept missing `session:<child>` until
  // the Host restarted. The directory listing is cheap, so every call re-lists it; a session directory not seen before
  // is the only thing that pays a header read (the header frame is immutable), and a removed directory drops out.
  const headers = new Map(); // '<workspace>/<dir>' -> { parent, child } | null
  let children = null;
  const load = () => {
    const next = new Map();
    const present = new Set();
    let workspaces = [];
    try {
      workspaces = readdirSync(sessionsRoot, { withFileTypes: true }).filter((entry) => entry.isDirectory());
    } catch {
      children = next;
      return;
    }
    for (const workspace of workspaces) {
      let dirs = [];
      try {
        dirs = readdirSync(join(sessionsRoot, workspace.name), { withFileTypes: true }).filter((entry) => entry.isDirectory());
      } catch {
        continue;
      }
      for (const dir of dirs) {
        const key = join(workspace.name, dir.name);
        present.add(key);
        if (!headers.has(key)) {
          try {
            const header = firstEventOf(readFileSync(join(sessionsRoot, workspace.name, dir.name, 'session.v4.jsonl.zstd')));
            let entry = null;
            if (header !== null && header.type === 'session') {
              const parent = typeof header.parentSession === 'string' ? String(header.parentSession).replace(/^session-/, '') : null;
              const child = String(header.id ?? dir.name).replace(/^session-/, '');
              if (parent !== null) entry = { parent, child };
            }
            headers.set(key, entry);
          } catch {
            /* a log that cannot be read is not a child; retried on the next scan (it may still be being written) */
          }
        }
        const hit = headers.get(key) ?? null;
        if (hit === null) continue;
        if (!next.has(hit.parent)) next.set(hit.parent, []);
        next.get(hit.parent).push(hit.child);
      }
    }
    for (const key of [...headers.keys()]) if (!present.has(key)) headers.delete(key);
    children = next;
  };
  return (sessionId) => {
    load();
    const bare = String(sessionId ?? '').replace(/^session-/, '');
    if (bare.length === 0 || children === null) return [];
    const out = [];
    const queue = [...(children.get(bare) ?? [])];
    const seen = new Set();
    while (queue.length > 0 && out.length < 200) {
      const next = queue.shift();
      if (seen.has(next)) continue;
      seen.add(next);
      out.push(next);
      for (const grandchild of children.get(next) ?? []) queue.push(grandchild);
    }
    return out;
  };
}

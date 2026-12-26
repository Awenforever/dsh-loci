/**
 * Import bridges for the memory plugins a user is likely leaving.
 *
 * Loci's own export format is round-trippable (see `export.js`); this module is
 * about the other direction — a user who already has memories in another DSH
 * plugin should not start from zero. Two formats are supported, each one verified
 * against the producer's own source rather than guessed:
 *
 * - **auto-memory** (`dsh-auto-memory`): one Markdown file per memory under
 *   `$DSH_HOME/memory/_user/` and `--<project>--/`, with YAML front matter written
 *   by its `serializeMemory()` (`name`, `title`, `description`, `type`, `pinned`,
 *   `disabled`, `status`, `evidence{quote}`, `supersedes`, `created`).
 * - **Claude Code memory**: `MEMORY.md` holding one line per memory, each linking
 *   a topic file whose body is the memory.
 *
 * Everything imported keeps its ancestors: which plugin it came from, which file, and the words it was written with,
 * all carried on the entry itself (`lineage.derivesFrom` plus a readable `flags: ['imported']`).
 *
 * It does **not** land in a queue. The first version parked every import as a `candidate` on the reasoning that another
 * plugin's trust level is not evidence for this store — but a queue nobody empties is a queue that hides memory rather
 * than vetting it, which is precisely how the v1 store ended up with thirteen unreviewed entries and exactly one memory
 * that ever reached a prompt. The origin is recorded and visible; the reader decides what to do with it.
 *
 * @module dsh-loci/store/importers
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { resolveChain } from '../provenance.js';
import { assertInside } from '../paths.js';

/** How many files a single import will read; a runaway directory must not hang. */
const MAX_FILES = 5000;

/** How long one imported body may be, matching the store's own cap. */
const MAX_BODY = 20_000;

/**
 * Parse the restricted YAML that auto-memory writes.
 *
 * Deliberately not a general YAML parser: the producer emits flat scalars plus one
 * level of nesting (`evidence: { quote, sessionId }`), and a dependency-free
 * reader for exactly that is both smaller and easier to reason about than a full
 * parser. Anything deeper is ignored rather than mis-read.
 *
 * @param text - the text between the `---` fences.
 * @returns a plain object; nested one-level maps become nested objects.
 */
export function parseRestrictedYaml(text) {
  const result = {};
  let currentKey;
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.replace(/\r$/, '');
    if (line.trim().length === 0 || line.trimStart().startsWith('#')) continue;
    const indented = /^\s+\S/.test(line);
    const match = /^(\s*)([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (match === null) continue;
    const [, indent, key, valueText] = match;
    const value = valueText.trim();
    if (indented && currentKey !== undefined) {
      if (typeof result[currentKey] !== 'object' || result[currentKey] === null) result[currentKey] = {};
      result[currentKey][key] = unquote(value);
      continue;
    }
    currentKey = key;
    result[key] = value.length === 0 ? {} : unquote(value);
  }
  return result;
}

/** Strip the quotes YAML writers add, and coerce the obvious scalars. */
function unquote(value) {
  if (value.length >= 2 && ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'")))) {
    return value.slice(1, -1);
  }
  if (value === 'true') return true;
  if (value === 'false') return false;
  if (value === 'null' || value === '~') return null;
  if (/^-?\d+$/.test(value)) return Number(value);
  return value;
}

/** Split a document into front matter and body. */
function splitFrontmatter(raw) {
  // Strip a BOM first: PowerShell's  -Encoding utf8 writes one, and so do many
  // editors. Without this the file has no front matter at all and silently
  // imports as one blob of body text.
  const text = String(raw ?? '').replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  if (!text.startsWith('---\n')) return { front: {}, body: text.trim() };
  const end = text.indexOf('\n---', 4);
  if (end < 0) return { front: {}, body: text.trim() };
  const front = parseRestrictedYaml(text.slice(4, end));
  const after = text.slice(end + 4).replace(/^\n+/, '');
  return { front, body: after.trim() };
}

/** Text of an fs error for the `errors` report. */
function errorText(error) {
  return String(error?.message ?? error);
}

/** Optional non-negative integer `maxFiles` for tests / API callers; defaults to MAX_FILES. */
function fileLimit(options) {
  const value = options?.maxFiles;
  return Number.isInteger(value) && value >= 0 ? value : MAX_FILES;
}

/**
 * Every `.md` file under a directory, bounded.
 *
 * 8.6.152: the peer-import walker used to return only the paths found, so an unreadable directory and everything past
 * MAX_FILES vanished without a word (the Loci export/import walker was fixed in 8.6.146; the peer walkers were not).
 * `options.report(file, message)` now receives one entry for an unreadable directory and one for truncation per walk
 * (`state.truncated` keeps nested calls from repeating it); `out` may be shared across sibling folders so one budget
 * covers all of them. The bound itself is unchanged and reachable files are still imported.
 */
function walkMarkdown(dir, out = [], options = {}) {
  const limit = Number.isInteger(options.limit) && options.limit >= 0 ? options.limit : MAX_FILES;
  const report = typeof options.report === 'function' ? options.report : null;
  const state = options.state ?? { truncated: false };
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    if (report !== null) report(dir, `cannot read directory: ${errorText(error)}`);
    return out;
  }
  for (const entry of entries) {
    if (out.length >= limit) {
      if (report !== null && !state.truncated) {
        state.truncated = true;
        report(dir, `file limit reached (${limit}); remaining Markdown files were not scanned`);
      }
      break;
    }
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walkMarkdown(path, out, { limit, report, state });
    else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) out.push(path);
  }
  return out;
}

/**
 * Map an auto-memory `type` onto a Loci kind.
 * @param type - the foreign type.
 * @returns the class the entry belongs to.
 */
function classFromAutoMemory(type) {
  // A feedback note is a lesson about how to work; everything else is a statement about the world.
  return type === 'feedback' ? 'procedure' : 'episode';
}

/**
 * Read an auto-memory store directory.
 *
 * Directory layout (from the producer): `_user/` for user-level entries and
 * `--<projectKey>--/` per project. A project directory's memories keep that
 * project's scope key so a merge does not collapse two projects into one.
 *
 * @param dir - the foreign `memory` directory.
 * @param options - `scopeKey`, `scopeLabel` (used for the `_user` folder); optional `errors` array receiving
 *   `{file, error}` for unreadable files/directories and truncation, and `maxFiles` (default MAX_FILES) bounding the
 *   Markdown files walked across all folders.
 * @returns entries ready for `store.writeMany`.
 */
export function readAutoMemory(dir, options = {}) {
  const entries = [];
  const problems = Array.isArray(options.errors) ? options.errors : null;
  const report = (file, error) => {
    if (problems !== null) problems.push({ file, error });
  };
  let wanted;
  try {
    wanted = existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [];
  } catch (error) {
    report(dir, `cannot read directory: ${errorText(error)}`);
    return entries;
  }
  // 8.6.152: one global budget across folders (previously each folder was walked independently and the entries check
  // let the total creep past MAX_FILES), and every problem is reported instead of silently skipped or thrown raw.
  const limit = fileLimit(options);
  const state = { truncated: false };
  const walked = [];
  const groups = [];
  for (const folder of wanted) {
    const start = walked.length;
    walkMarkdown(join(dir, folder.name), walked, { limit, report, state });
    groups.push({ folder, files: walked.slice(start) });
  }
  for (const { folder, files } of groups) {
    const isUser = folder.name === '_user';
    const scopeKey = isUser ? (options.scopeKey ?? 'global:') : `workspace:${folder.name}`;
    const scopeLabel = isUser ? (options.scopeLabel ?? 'imported (auto-memory user)') : folder.name;
    for (const file of files) {
      let raw;
      try {
        raw = readFileSync(file, 'utf8');
      } catch (error) {
        // 8.6.152: one unreadable topic file used to abort the whole auto-memory import; report that file and keep
        // importing the others (same contract the Claude bridge got in 8.6.147).
        report(relative(dir, file), errorText(error));
        continue;
      }
      const { front, body } = splitFrontmatter(raw);
      // A disabled or superseded foreign entry is history, not knowledge.
      if (front.disabled === true || front.supersededBy !== undefined) continue;
      const title = String(front.title ?? front.name ?? basename(file, '.md')).trim();
      if (title.length === 0 || body.length === 0) continue;
      entries.push({
        scope: isUser ? 'global' : 'workspace',
        scopeKey,
        scopeLabel,
        title: title.slice(0, 200),
        body: body.slice(0, MAX_BODY),
        tags: [],
        entities: [],
        // **An immigrant has ancestors.** This memory was not born here, and that is exactly what is recorded: which
        // plugin it came from, which file, and the words it was written with. It is not parked in a queue waiting for a
        // person to sign it, because a queue nobody empties is how the previous version of this store ended up with
        // thirteen unreviewed entries and one memory that ever reached a prompt.
        //
        // The origin travels with the entry — `flags: ['imported']` for a cheap filter, `lineage.derivesFrom` for the
        // full chain — so a reader can see it came from elsewhere without having to trust a status flag about it.
        status: 'active',
        class: classFromAutoMemory(front.type),
        trustSource: 'import',
        flags: ['imported'],
        lineage: {
          derivesFrom: {
            kind: 'import',
            source: 'auto-memory',
            file: file,
            folder: folder.name,
            // The source plugin's own record of the words, when it kept one.
            quote: typeof front.evidence?.quote === 'string' ? front.evidence.quote : null,
            sourceName: typeof front.name === 'string' ? front.name : null,
            sourceCreated: typeof front.created === 'string' ? front.created : null,
          },
        },
        sourceRef: `auto-memory:${folder.name}/${basename(file)}`,
        evidence: { note: `imported from auto-memory at ${file}` },
      });
    }
  }
  return entries;
}

/**
 * Read a Claude Code memory directory.
 *
 * `MEMORY.md` lists one memory per line, usually `- [Title](file.md) — hook`. The
 * link target is relative to the index. Files not listed in the index are still
 * read (the index is a convenience, not the truth), so a hand-added topic file is
 * not silently lost.
 *
 * @param dir - directory containing `MEMORY.md`.
 * @param options - `scopeKey`, `scopeLabel`; optional `errors` array (as in readAutoMemory) and `maxFiles`.
 * @returns entries ready for `store.writeMany`.
 */
export function readClaudeMemory(dir, options = {}) {
  const index = join(dir, 'MEMORY.md');
  const entries = [];
  const scopeKey = options.scopeKey ?? 'workspace:claude-import';
  const scopeLabel = options.scopeLabel ?? 'imported (claude)';
  const seen = new Set();
  const problems = Array.isArray(options.errors) ? options.errors : null;
  const report = (file, error) => {
    if (problems !== null) problems.push({ file, error });
  };

  const push = (file, fallbackTitle) => {
    // 8.6.147: a link in MEMORY.md is untrusted input. It used to be joined onto dir and read as-is, so `../x.md` or a
    // symlink inside dir could import a Markdown file from OUTSIDE the directory the user pointed at. Confine every
    // target to dir with the same guard the Loci import uses (lexical + realpath); a refused link is reported, not
    // followed. A dangling link used to vanish without a word — it is reported too, and the rest still imports.
    let path;
    try {
      path = assertInside(dir, join(dir, file));
    } catch (error) {
      report(file, String(error?.message ?? error));
      return;
    }
    if (seen.has(path)) return;
    if (!existsSync(path)) {
      report(file, `linked file not found: ${path}`);
      return;
    }
    seen.add(path);
    let raw;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      // An unreadable topic file used to abort the whole peer import; report that one file and keep the others.
      report(file, String(error?.message ?? error));
      return;
    }
    const { front, body } = splitFrontmatter(raw);
    const heading = /^#\s+(.+)$/m.exec(body)?.[1]?.trim();
    const title = String(front.title ?? front.name ?? heading ?? fallbackTitle ?? basename(file, '.md')).trim();
    const text = body.replace(/^#\s+.+$/m, '').trim();
    if (title.length === 0 || text.length === 0) return;
    entries.push({
      scope: 'workspace',
      scopeKey,
      scopeLabel,
      title: title.slice(0, 200),
      body: text.slice(0, MAX_BODY),
      tags: [],
      entities: [],
      // Same reasoning as the auto-memory bridge: the ancestor is recorded, not hidden behind a status flag.
      status: 'active',
      class: classFromAutoMemory(front.type),
      trustSource: 'import',
      flags: ['imported'],
      lineage: {
        derivesFrom: {
          kind: 'import',
          source: 'claude-memory',
          file,
          path,
          sourceName: typeof front.name === 'string' ? front.name : null,
          quote: typeof front.evidence?.quote === 'string' ? front.evidence.quote : null,
        },
      },
      sourceRef: `claude-memory:${file}`,
      evidence: { note: `imported from Claude memory at ${path}` },
    });
  };

  const limit = fileLimit(options);
  if (existsSync(index)) {
    let indexRaw = '';
    try {
      indexRaw = readFileSync(index, 'utf8');
    } catch (error) {
      // 8.6.152: an unreadable MEMORY.md is reported; the topic files on disk are still read below.
      report('MEMORY.md', errorText(error));
    }
    for (const line of indexRaw.split('\n')) {
      const link = /\[([^\]]+)\]\(([^)]+\.md)\)/.exec(line);
      if (link !== null) push(link[2], link[1]);
    }
  }
  const state = { truncated: false };
  for (const file of walkMarkdown(dir, [], { limit, report, state })) {
    if (basename(file).toLowerCase() === 'memory.md') continue;
    push(relative(dir, file), basename(file, '.md'));
  }
  return entries;
}

/** A small relative-path helper (avoids importing `node:path` twice). */
function relative(from, to) {
  const base = from.endsWith('\\') || from.endsWith('/') ? from : `${from}${from.includes('\\') ? '\\' : '/'}`;
  return to.startsWith(base) ? to.slice(base.length) : basename(to);
}

/**
 * Import from a named peer format.
 *
 * @param store - open store.
 * @param request - `from` (`auto-memory`|`claude`), `dir`, `scopeKey`, `scopeLabel`, `dryRun`.
 * @returns `{from, read, imported, skipped, errors}`.
 */
export function importPeer(store, request) {
  const from = request?.from;
  if (from !== 'auto-memory' && from !== 'claude') {
    throw new Error(`unknown import format: ${from}; expected auto-memory or claude`);
  }
  const dir = request?.dir;
  if (typeof dir !== 'string' || dir.length === 0) throw new Error('import requires --dir');
  if (!existsSync(dir) || !statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);

  // 8.6.147 / 8.6.152: per-file problems from both peer readers (Claude links that leave dir, dangling links and
  // unreadable topic files or MEMORY.md; unreadable auto-memory topic files) and from the bounded walker (unreadable
  // directories, files beyond MAX_FILES) come back in the existing `errors` field instead of being dropped or aborting
  // the batch. Read the errors on every return path so a dry run or a zero-entry import reports them too.
  const errors = [];
  const entries = from === 'auto-memory'
    ? readAutoMemory(dir, { ...(request ?? {}), errors })
    : readClaudeMemory(dir, { ...(request ?? {}), errors });
  if (request?.dryRun === true) return { from, read: entries.length, imported: 0, skipped: entries.length, errors };
  if (entries.length === 0) return { from, read: 0, imported: 0, skipped: 0, errors };
  // The person running the command is the author of what lands, and provenance should say so rather than "unknown". An
  // import is not anonymous just because no model wrote it: "who put this in my store" has an answer, and it is the
  // account that typed `loci import`.
  const cliOrigin = request?.origin ?? {
    kind: 'cli',
    key: typeof process.env.USERNAME === 'string' && process.env.USERNAME !== '' ? process.env.USERNAME : 'unknown',
    label: `import via CLI (${from})`,
  };
  const withOrigin = entries.map((entry) => {
    // Each imported entry gets a real path, computed here rather than left to the caller: a CLI import has no session
    // object to derive one from, and an imported memory with no provenance is exactly the "where did this come from"
    // problem the tree exists to answer.
    const chain = resolveChain({
      origin: cliOrigin,
      workspaceKey: entry.scopeKey,
      workspaceLabel: entry.scopeLabel,
    });
    return {
      ...entry,
      path: chain.path,
      nodeId: chain.nodeId,
      provenance: chain.chain,
      origin: cliOrigin,
    };
  });
  const ids = store.writeMany(withOrigin, { source: `import:${from}` });
  return { from, read: entries.length, imported: ids.length, skipped: 0, errors };
}

/** Re-exported for tests: the fence splitter is the one piece with edge cases. */
export { splitFrontmatter };

/**
 * Markdown projection and re-import.
 *
 * SQLite is the transactional truth; Markdown is the human-readable projection
 * people actually want in a git repo or a backup. Export is total (every
 * revision that is still the head, plus closed history in a second file) and
 * import is deliberately lossy in one direction: an imported entry is always a
 * candidate, so a file someone hands you can never silently become prompt text.
 * @module dsh-loci/store/export
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { assertInside } from '../paths.js';
import { resolveChain } from '../provenance.js';
import { SCOPE_KINDS } from '../scope.js';
import { SINGLE_LINE_EXCEPTIONS_MESSAGE, hasLineBreakExceptions } from './boundary-exceptions.js';

/**
 * Current projection format version, written into every file's front matter.
 * 2 (8.6.47, round 89): adds the exact JSON-scalar `evidence_quote` front-matter field and a display-only trailer; the
 * reader treats format 2 documents strictly (no speculative stripping of body text that merely looks like a trailer).
 */
export const EXPORT_FORMAT = 2;

/**
 * Serialize one scalar the way a YAML reader expects.
 * @param value - string, number, boolean, null, or array.
 * @returns the serialized value.
 */
function scalar(value) {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => JSON.stringify(String(item))).join(', ')}]`;
  return JSON.stringify(String(value));
}

/**
 * 8.6.212 (round 265): the structural part of `entry.lineage` that a markdown backup may write and a document may
 * restore. Boundary algebra records `operation` (`boundary-algebra` / `split` / `synthesize` / `merge`), the source id
 * (`derivedFromBoundary`, `splitFrom`), the source id list (`synthesizedFrom`, `resolvedConflictWith`) and, for a
 * merge, `contributions`. Those survived neither export (toMarkdown never wrote a lineage line) nor import (every
 * imported entry's lineage was replaced by `{ derivesFrom: { kind: 'import', file, originPath } }`), so a backup round
 * trip turned a derived boundary back into an ordinary one.
 *
 * Only this structural subset travels: known operation names, bounded id strings, and bounded merge contribution rows
 * (id, revision, class, status, muBorn). Free-text `reason`, `derivesFrom` (the export's own revision pointer), and
 * unknown objects such as `proposals` are never exported or imported — an imported document cannot inject arbitrary
 * text or shape into the lineage the model reads. The import still sets its own `derivesFrom` import record.
 */
const LINEAGE_OPERATIONS = new Set(['boundary-algebra', 'split', 'synthesize', 'merge']);
const LINEAGE_ID_LIMIT = 120;

function lineageId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= LINEAGE_ID_LIMIT ? value : undefined;
}

function structuralLineage(value) {
  let source = value;
  if (typeof source === 'string') {
    try {
      source = JSON.parse(source);
    } catch {
      return undefined;
    }
  }
  if (source === null || source === undefined || typeof source !== 'object' || Array.isArray(source)) return undefined;
  const out = {};
  if (typeof source.operation === 'string' && LINEAGE_OPERATIONS.has(source.operation)) out.operation = source.operation;
  for (const key of ['derivedFromBoundary', 'splitFrom']) {
    const id = lineageId(source[key]);
    if (id !== undefined) out[key] = id;
  }
  for (const key of ['synthesizedFrom', 'resolvedConflictWith']) {
    if (!Array.isArray(source[key])) continue;
    const ids = source[key].slice(0, 32).map(lineageId).filter((id) => id !== undefined);
    if (ids.length > 0) out[key] = ids;
  }
  if (Array.isArray(source.contributions)) {
    const contributions = source.contributions
      .slice(0, 64)
      .filter((item) => item !== null && typeof item === 'object' && !Array.isArray(item) && lineageId(item.id) !== undefined)
      .map((item) => ({
        id: item.id,
        revision: Number.isSafeInteger(item.revision) ? item.revision : null,
        class: typeof item.class === 'string' ? item.class.slice(0, 40) : null,
        status: typeof item.status === 'string' ? item.status.slice(0, 40) : null,
        muBorn: Number.isFinite(item.muBorn) ? item.muBorn : null,
      }));
    if (contributions.length > 0) out.contributions = contributions;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 8.6.214 (round 267): a list field a document writes (tags, entities, exceptions, steps) must be a JSON array of
 * strings when it is present. fromMarkdown now keeps a malformed bracket value as its raw text (it used to fabricate
 * [] on a JSON syntax error and so silently dropped the list), and a present non-array tags / entities value was
 * dropped while a non-string tag item was coerced by the store — the same rule 8.6.213 / round 266 applied to
 * exceptions and steps. Missing stays fine ([] / the class default); anything present that is not an array of
 * strings refuses the whole file with a named error.
 */
function arrayOfStringsProblem(field, value) {
  if (value === undefined) return undefined;
  return Array.isArray(value) && value.every((item) => typeof item === 'string') ? undefined : `${field} must be an array of strings`;
}

/**
 * 8.6.215 (round 268): a present scalar text field must be a string (null is treated like absent — a missing field
 * and an explicit null both import with the column default). The old `typeof ... === 'string'` guards silently
 * dropped a number / array / object / boolean written in the document: goal: 12345 imported with goal null,
 * when_condition: 5 with no condition, attempt: 7 with attempt null, verify_cmd: true with null.
 */
function stringProblem(field, value) {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'string' ? undefined : `${field} must be a string`;
}

/**
 * 8.6.216 (round 269): a present boolean flag must be a boolean (null is treated like absent). `archived: "true"` or
 * `pinned: 1` used to fail the `=== true` test and import the entry active / unpinned without a word.
 */
function booleanProblem(field, value) {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'boolean' ? undefined : `${field} must be a boolean`;
}

/**
 * 8.6.236 (round 291): the event-time interval in the projection. toMarkdown has always written `valid_from` and
 * `valid_to` (null = open-ended), but the importer never read them, so every export → import reset valid_from to the
 * import instant and valid_to to NULL: an expired entry came back live and a future-valid entry lost its end. A present
 * value must be a finite number; missing / null keeps the legacy default (import time / open-ended).
 */
function finiteNumberProblem(field, value) {
  if (value === undefined || value === null) return undefined;
  return typeof value === 'number' && Number.isFinite(value) ? undefined : `${field} must be a finite number`;
}

/**
 * Class-specific fields that belong in the projection (8.6.44, round 86).
 *
 * The first version of the Markdown export carried only the shared envelope (id, scope, class, tags, …). A boundary
 * came back as a boundary without its strength (reset to hard), without its exceptions (emptied) and without its
 * constraint (when_condition dropped); a procedure lost goal / outcome key / steps / verify command; an episode lost
 * when / attempt / outcome / next. Each field is emitted only when the stored entry actually carries a value (a
 * boundary always carries strength and exceptions, an episode's empty lesson fields stay absent). The reader lives in
 * importMarkdown below; older exports without these lines import exactly as before.
 *
 * 8.6.45 (reviewer-r87 N4): procedure goal / outcome_key / verify_cmd are written for ANY string, including the empty
 * string — direct Store callers can store "", and omitting it turned the round trip into null. (steps stay omitted when
 * empty because mapRow reads a missing/null steps column as [] either way; non-string array items are projected by
 * String() as the whole projection has always done.)
 */
function classFields(entry) {
  const out = [];
  const text = (value) => typeof value === 'string' && value.length > 0;
  if (text(entry.whenCondition)) out.push(['when_condition', entry.whenCondition]);
  if (entry.class === 'boundary') {
    out.push(['strength', entry.strength === 'soft' || entry.strength === 'advisory' ? entry.strength : 'hard']);
    out.push(['exceptions', Array.isArray(entry.exceptions) ? entry.exceptions : []]);
  } else if (entry.class === 'procedure') {
    if (typeof entry.goal === 'string') out.push(['goal', entry.goal]);
    if (typeof entry.outcomeKey === 'string') out.push(['outcome_key', entry.outcomeKey]);
    if (Array.isArray(entry.steps) && entry.steps.length > 0) out.push(['steps', entry.steps]);
    if (typeof entry.verifyCmd === 'string') out.push(['verify_cmd', entry.verifyCmd]);
  } else if (entry.class === 'episode') {
    if (text(entry.attempt)) out.push(['attempt', entry.attempt]);
    if (text(entry.outcome)) out.push(['outcome', entry.outcome]);
    if (text(entry.next)) out.push(['next', entry.next]);
  }
  return out;
}

/**
 * One entry as a Markdown document with JSON-valued front matter.
 * @param entry - mapped store entry.
 * @returns the document text.
 */
export function toMarkdown(entry) {
  const evidenceQuote = typeof entry.evidence?.quote === 'string' && entry.evidence.quote.length > 0 ? entry.evidence.quote : null;
  const lineage = structuralLineage(entry.lineage);
  const front = [
    '---',
    `format: ${EXPORT_FORMAT}`,
    `id: ${scalar(entry.id)}`,
    `revision: ${entry.revision}`,
      `scope: ${scalar(entry.scope)}`,
    `scope_key: ${scalar(entry.scopeKey)}`,
    `title: ${scalar(entry.title)}`,
    `status: ${scalar(entry.status)}`,
    // 8.6.92: the stored flags travel with the projection too (right after status). The quarantine gate is a flag, not
    // a status: a withheld entry is `status: "active"`, so without this line the human-readable backup showed an
    // instruction-like / index-echo entry — and a secret-redacted one — exactly like a clean memory. Emitted only when
    // the entry carries flags; a JSON array scalar like `tags`. Import does NOT copy flags from a document (the writer
    // re-runs the sanitiser on the content; a document cannot grant itself trust).
    ...(Array.isArray(entry.flags) && entry.flags.length > 0 ? [`flags: ${scalar(entry.flags)}`] : []),
    // Without this a round trip turns every boundary and procedure back into an episode, because the importer has nothing to
    // restore and falls back to the default class.
    `class: ${scalar(entry.class)}`,
    // Where it sat when it was written. Observational: an import keeps it as ancestry rather than adopting it, because
    // the device and workspace it names belong to the machine that exported it.
    `path: ${scalar(entry.path)}`,
    `trust_source: ${scalar(entry.trustSource)}`,
    `valid_from: ${entry.validFrom}`,
    `valid_to: ${entry.validTo === null ? 'null' : entry.validTo}`,
    `recorded_at: ${entry.recordedAt}`,
    `superseded_by: ${scalar(entry.supersededBy)}`,
    `tags: ${scalar(entry.tags)}`,
    // 8.6.220 (round 273): aliases keep the old wording findable after a rewrite, but the backup used to drop them
    // (toMarkdown wrote no line and writeMany never stored prepared.aliases), so an import came back with aliases [].
    // Emitted only when the entry carries aliases, so an entry without them keeps the previous projection shape.
    // importMarkdown validates the list and writeMany runs the aliases through prepareForStorage again.
    ...(Array.isArray(entry.aliases) && entry.aliases.length > 0 ? [`aliases: ${scalar(entry.aliases)}`] : []),
    `entities: ${scalar(entry.entities.map((entity) => entity.name))}`,
    `source_session: ${scalar(entry.sourceSession)}`,
    `source_ref: ${scalar(entry.sourceRef)}`,
    // 8.6.44 (round 86): strength / exceptions / when_condition for a boundary, goal / outcome_key / steps /
    // verify_cmd for a procedure, attempt / outcome / next for an episode — so a round trip keeps what the entry says.
    ...classFields(entry).map(([key, value]) => `${key}: ${scalar(value)}`),
    // 8.6.212 (round 265): boundary-algebra structural lineage, as one JSON object line (empty for ordinary entries).
    ...(lineage === undefined ? [] : [`lineage: ${JSON.stringify(lineage)}`]),
    // 8.6.46 (round 88): lifecycle the person chose travels with the entry. Archived / pinned entries used to come
    // back active / unpinned on import because neither state was projected; soft-deleted tombstones are no longer
    // exported at all (exportMarkdown skips them) — see the notes there and in importMarkdown.
    ...(entry.archivedAt === null || entry.archivedAt === undefined ? [] : ['archived: true']),
    ...(entry.pinned === true ? ['pinned: true'] : []),
    // 8.6.47 (round 89): the exact evidence quote (newlines included) as a JSON scalar; the trailer below is display only.
    ...(evidenceQuote === null ? [] : [`evidence_quote: ${scalar(evidenceQuote)}`]),
    '---',
    '',
    entry.body,
    '',
  ];
  // 8.6.47 (round 89): human-readable rendering only. Newlines inside the quote are folded to spaces so the block
  // stays one line; the exact quote (including newlines) travels in the `evidence_quote` front-matter field.
  if (evidenceQuote !== null) front.push(`> Evidence: “${evidenceQuote.replace(/\r\n|\r|\n/g, ' ')}”`, '');
  return front.join('\n');
}

/**
 * Parse a document produced by {@link toMarkdown}.
 *
 * 8.6.45 (reviewer-r87 N2): CRLF (or lone CR) line endings and a leading UTF-8 BOM are normalised first — before this
 * a document saved through a CRLF editor / git autocrlf, or with a BOM, was not recognised and was silently skipped
 * (imported 0, skipped 1, errors []). Trailing whitespace is trimmed before any trailer handling.
 *
 * 8.6.46 (round 88): the quote inside the generated trailer is returned as `evidenceQuote` so importMarkdown can store
 * it as the entry's evidence quote again (it used to be display-only, the imported evidence quote was "").
 *
 * 8.6.47 (round 89, reviewer-r89 F2): format 2 documents carry the exact quote in the JSON-scalar `evidence_quote`
 * front-matter field and only a one-line display trailer at the end (newlines folded to spaces by toMarkdown). The
 * reader takes the exact quote from the field and strips a trailer from a format 2 document only when that field is
 * present — so a format 2 body that itself ends with a `> Evidence: “…”` paragraph is kept intact. Legacy format 1
 * documents (and hand-written docs with no format) have no field: the LAST `\n\n> Evidence: “` block ending the
 * document in `”` is stripped and its quoted text taken as the quote, now spanning multiple lines and tolerating
 * trailing blank lines (toMarkdown used to emit a multi-line quote raw, which the earlier single-line regex missed).
 * @param text - file contents.
 * @returns `{front, body, evidenceQuote}` (evidenceQuote null when there is no quote) or undefined.
 */
export function fromMarkdown(text) {
  let source = typeof text === 'string' ? text : '';
  if (source.charCodeAt(0) === 0xfeff) source = source.slice(1);
  source = source.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!source.startsWith('---\n')) return undefined;
  const end = source.indexOf('\n---\n', 4);
  if (end < 0) return undefined;
  const frontText = source.slice(4, end);
  let body = source.slice(end + 5).replace(/\s+$/, '');
  const front = {};
  for (const line of frontText.split('\n')) {
    const at = line.indexOf(':');
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    const raw = line.slice(at + 1).trim();
    if (raw === 'null') front[key] = null;
    else if (/^-?\d+$/.test(raw)) front[key] = Number(raw);
    else if (raw.startsWith('[')) {
      try {
        front[key] = JSON.parse(raw);
      } catch {
        // 8.6.214 (round 267): a bracket value that is not valid JSON is kept as the raw text it is, never
        // fabricated into [] — the empty array was indistinguishable from a real empty list and hid the syntax error
        // (exceptions: ["valid waiver", / steps: ["step one", / tags: [alpha, beta] all imported as empty lists).
        // importMarkdown then refuses a present list field that is not an array of strings.
        front[key] = raw;
      }
    } else {
      try {
        front[key] = JSON.parse(raw);
      } catch {
        front[key] = raw.replace(/^"|"$/g, '');
      }
    }
  }
  let evidenceQuote = typeof front.evidence_quote === 'string' && front.evidence_quote.length > 0 ? front.evidence_quote : null;
  const format = Number.isFinite(front.format) ? front.format : 1;
  if (format >= 2) {
    // 8.6.52 (round 94, reviewer-r93 F3): a format 2 document takes its exact quote from evidence_quote and strips
    // ONLY the exact generated display trailer. The old last-marker heuristic also fired when that trailer was
    // absent or edited, deleting a body-ending paragraph that merely looked like one.
    if (evidenceQuote !== null) {
      const display = `\n\n> Evidence: “${evidenceQuote.replace(/\r\n|\r|\n/g, ' ')}”`;
      if (body.endsWith(display)) body = body.slice(0, -display.length);
    }
  } else {
    // Legacy format 1 / format-less documents keep the last-marker heuristic (multi-line quotes, trailing blank lines).
    const marker = '\n\n> Evidence: “';
    const at = body.lastIndexOf(marker);
    if (at >= 0 && body.endsWith('”')) {
      const quoted = body.slice(at + marker.length, -1);
      body = body.slice(0, at);
      if (evidenceQuote === null) evidenceQuote = quoted;
    }
  }
  return { front, body, evidenceQuote };
}

/** Paths are compared the way the filesystem does: case-insensitively on Windows and default macOS volumes. */
const CASE_INSENSITIVE_PATHS = process.platform === 'win32' || process.platform === 'darwin';

/**
 * Canonical key for comparing a walked path with a written path.
 * @param file - path.
 * @returns resolved path, case-folded on case-insensitive platforms.
 */
function pathKey(file) {
  const absolute = resolve(file);
  return CASE_INSENSITIVE_PATHS ? absolute.toLowerCase() : absolute;
}

/** The only classes the exporter writes documents under. */
const GENERATED_CLASSES = ['episode', 'boundary', 'procedure'];

/**
 * 8.6.52 (round 94, reviewer-r93 F2/F4): is this walked file one of OUR generated documents?
 * A file is a candidate for stale pruning only when its front matter has the full generated shape (format 1 or 2,
 * a valid scope and class, string id/title/status) AND it sits exactly at
 * `<markdown>/<scope>/<class>/<id>.md` (compared with filesystem case semantics). A user's own Markdown note that
 * merely happens to carry `id` + numeric `format` — at the root, with format 3, with an unrelated filename, or with
 * missing fields — is not ours and is never deleted.
 * @param paths - layout paths.
 * @param file - path returned by walkMarkdown.
 * @param front - parsed front matter.
 * @returns true only for a generated document at its generated location.
 */
function isGeneratedDocumentAt(paths, file, front) {
  if (front === null || typeof front !== 'object') return false;
  if (front.format !== 1 && front.format !== 2) return false;
  if (!SCOPE_KINDS.includes(front.scope)) return false;
  if (!GENERATED_CLASSES.includes(front.class)) return false;
  if (typeof front.id !== 'string' || front.id.length === 0) return false;
  if (typeof front.title !== 'string' || front.title.length === 0) return false;
  if (typeof front.status !== 'string' || front.status.length === 0) return false;
  const expected = join(paths.markdown, safeName(front.scope), safeName(front.class), `${safeName(front.id)}.md`);
  return pathKey(file) === pathKey(expected);
}

/**
 * Write every current entry as Markdown under `<root>/markdown/<scope>/<class>/`.
 * Closed history is written once as `history-<timestamp>.md` in the export dir.
 *
 * 8.6.47 (round 89, reviewer-r89 F1): `paths.markdown` is a generated projection and is reused between exports. After
 * writing the live entries, every generated document in that tree that this run did not write — a soft-deleted or
 * superseded entry skipped above, an entry that moved scope/class — is removed, so a stale file can never resurrect a
 * deleted memory on a later import. Files that are not generated documents are left untouched.
 * @param store - open store.
 * @param paths - layout paths.
 * @returns `{files, bytes, exportFile, staleRemoved}`.
 */
export function exportMarkdown(store, paths) {
  const ids = store.allHeadIds();
  // 8.6.145: the same "not a directory: <dir>" guard importMarkdown gained in 8.6.144, for the two directories export
  // writes into. Direct library callers (and the API route) used to get a raw EEXIST from mkdirSync here when a file
  // occupied the path.
  if (existsSync(paths.markdown) && !statSync(paths.markdown).isDirectory()) throw new Error(`not a directory: ${paths.markdown}`);
  // 8.6.158: both output directories are checked BEFORE anything is written. The exports guard used to sit at the end,
  // after the entry markdown files had been rewritten and stale documents pruned: an export that then failed still
  // changed the projection on disk. A broken exports path now refuses up front and leaves the markdown tree untouched.
  if (existsSync(paths.exports) && !statSync(paths.exports).isDirectory()) throw new Error(`not a directory: ${paths.exports}`);
  // 8.6.162: containment of the two output ROOTS themselves, before any planning write. Observed on 8.6.161 with
  // probe-export-rootlink-r211.mjs (throwaway mkdtemp home, real Store/layout, a user sentinel file in a separate
  // outside dir): with `paths.exports` replaced by a junction to that outside dir, exportMarkdown returned normally
  // (files 1, bytes 374, staleRemoved 0) and wrote `memory-<ms>.md` (80 bytes) through the junction into the outside
  // directory next to the sentinel, outside `paths.root`. The summary writer used `join(paths.exports, …)` without
  // checking where the exports root resolves. Replacing `paths.markdown` by a junction to an outside dir threw, but only
  // later inside the nested assertInside (when entries existed) and with a message naming the outside target as the
  // root (`refusing path outside <outsideB>: <home>\…\markdown\workspace`). Both roots now go through
  // assertInside(paths.root, root) (lexical + realpath of the deepest existing prefix) before the first mkdir/write, so
  // an outside-resolving junction/symlink is refused up front with `refusing path outside <paths.root>: <root> resolves
  // to <outside>`. Links that resolve INSIDE paths.root stay allowed here (same containment rule as elsewhere). When
  // paths.root itself does not exist yet there is nothing under it to resolve, so the check is skipped rather than
  // letting deepestExisting climb above the missing root (the false-refusal class of 8.6.160/8.6.161).
  if (existsSync(paths.root)) {
    assertInside(paths.root, paths.markdown);
    assertInside(paths.root, paths.exports);
  }
  // 8.6.160: plan every document and validate its nested target directory BEFORE the first mkdir/write. Observed on
  // 8.6.159 (probe-export-preflight-r210.mjs): with a workspace entry followed by a project entry and a regular file at
  // markdown/project, exportMarkdown wrote workspace/episode/<id>.md and then threw the raw ENOTDIR from mkdirSync; with
  // a junction at markdown/project pointing outside, it wrote the workspace document and then threw `refusing path
  // outside … resolves to …`. The two roots were preflighted in 8.6.158, but a broken nested target still failed
  // halfway through the run, leaving the projection partly rewritten without a summary. Planning below is read-only:
  // the get/skip decisions, the lexical+realpath containment check (assertInside) and the check that an existing
  // scope/class component is a directory all run before mkdirSync(paths.markdown) or any write. A preflight failure now
  // leaves the markdown tree and the exports directory untouched; a directory outside the root still throws the
  // assertInside refusal, and an existing non-directory component throws `not a directory: <component>`.
  // 8.6.161: only validate components below the root when that root already exists. On a fresh layout (or a library
  // caller passing paths before the first export) paths.markdown itself may be absent; assertInside's realpath check
  // then resolves the deepest existing prefix of <not-yet-existing root>/<scope> to the parent of the missing root
  // and falsely refuses it (`refusing path outside … resolves to <root>`). With no root there is nothing below it to
  // validate; the later mkdirSync creates plain directories. The extracted-registry probe-reg8760 caught this on its
  // healthy fresh-root control (8.6.160 shipped with it; 8.6.161 fixes it and the r211 suite gained a fresh-root test).
  const markdownRootExists = existsSync(paths.markdown);
  const planned = [];
  for (const id of ids) {
    let entry;
    try {
      entry = store.get(id, { includeHistory: false }).entry;
    } catch {
      continue;
    }
    // 8.6.46 (round 88): a forgotten (soft-deleted) row stays in memory_head as a tombstone. It used to be exported as
    // an ordinary document (status: "deleted") and the importer ignored that status, so export → import resurrected a
    // deleted memory as an active entry. Deletions are not projected as documents.
    // 8.6.47 (round 89, reviewer-r89 N1): a superseded revision (e.g. a merge source) is closed history, not a live
    // memory; exporting it made a later import resurrect the merged-away source as a live entry.
    if (entry.status === 'deleted' || entry.status === 'superseded' || (entry.deletedAt !== null && entry.deletedAt !== undefined)) continue;
    // Entry field is `class` (schema v20 renamed kind); reading entry.kind wrote every file under `unknown/`.
    // Each component is validated in turn so an existing regular file at <markdown>/<scope> (or <scope>/<class>) is
    // reported as `not a directory: <that path>` before anything is written, and a link that resolves outside the
    // markdown root is refused by assertInside even though its Dirent looks like a directory.
    let dir = paths.markdown;
    for (const segment of [safeName(entry.scope), safeName(entry.class ?? 'episode')]) {
      dir = join(dir, segment);
      if (markdownRootExists) {
        dir = assertInside(paths.markdown, dir);
        if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
      }
    }
    planned.push({ dir, file: join(dir, `${safeName(entry.id)}.md`), text: toMarkdown(entry) });
  }
  mkdirSync(paths.markdown, { recursive: true });
  let files = 0;
  let bytes = 0;
  const writtenPaths = new Set();
  for (const item of planned) {
    mkdirSync(item.dir, { recursive: true });
    writeFileSync(item.file, item.text, 'utf8');
    writtenPaths.add(pathKey(item.file));
    files += 1;
    bytes += Buffer.byteLength(item.text, 'utf8');
  }
  let staleRemoved = 0;
  // 8.6.54 (round 96, reviewer-r93 N1): prune by reading the generated directories directly instead of the capped
  // import walker (walkMarkdown stops after 1000 files or depth 4, so stale documents in later directories were
  // silently skipped). Every removable document must live at <markdown>/<scope>/<class>/<id>.md for a supported
  // scope/class anyway (isGeneratedDocumentAt); readdirSync returns every name in each directory — no count cap.
  for (const file of generatedDocumentFiles(paths)) {
    if (writtenPaths.has(pathKey(file))) continue;
    let parsed;
    try {
      parsed = fromMarkdown(readFileSync(file, 'utf8'));
    } catch {
      continue;
    }
    // 8.6.52 (round 94, reviewer-r93 F4): only stale documents that are fully ours (shape + location) are removed.
    if (parsed === undefined || !isGeneratedDocumentAt(paths, file, parsed.front)) continue;
    try {
      unlinkSync(file);
      staleRemoved += 1;
    } catch {
      /* best effort: a file that cannot be removed now stays for the next export */
    }
  }
  mkdirSync(paths.exports, { recursive: true });
  // 8.6.158: the summary file is never allowed to replace another export's summary. `memory-<Date.now()>.md` was
  // timestamp-only, so two exports in the same millisecond silently returned the same path and the first summary was
  // lost (the same collision 8.6.157 fixed for snapshots). Keep the epoch-ms name and take the smallest free suffix;
  // `wx` makes the create exclusive so even another process cannot make this export overwrite its file.
  const summary = `# Loci memory export\n\nExported ${new Date().toISOString()} · ${files} files · ${bytes} bytes\n`;
  let at = Number(Date.now());
  let exportFile;
  for (;;) {
    exportFile = join(paths.exports, `memory-${at}.md`);
    if (existsSync(exportFile)) {
      at += 1;
      continue;
    }
    try {
      writeFileSync(exportFile, summary, { encoding: 'utf8', flag: 'wx' });
      break;
    } catch (error) {
      if (error?.code === 'EEXIST') {
        at += 1;
        continue;
      }
      throw error;
    }
  }
  return { files, bytes, exportFile, staleRemoved };
}

/**
 * Import Markdown files from a directory (default: the export directory).
 * Every imported entry is stored as a candidate with `trust_source: 'import'`.
 *
 * The reader and the writer have to agree on where the files are: `exportMarkdown`
 * writes entries under `<root>/markdown/<scope>/<kind>/` and only a one-line
 * summary under `<root>/exports/`, so defaulting the import to `exports` made
 * "export then import" a no-op. The default is now the tree that actually holds
 * the entries.
 *
 * The original scope is restored from the front matter: a fact exported from one
 * project and imported must not silently reappear as "imported" in another.
 *
 * @param store - open store.
 * @param paths - layout paths.
 * @param options - `dir`, `scopeKey`, `scopeLabel` (used only when a file has no scope).
 * @returns `{imported, skipped, errors}`.
 */
/** The OS user this import is running as; an empty key would build a path segment nobody can resolve. */
function importOriginKey() {
  const name = typeof process.env.USERNAME === 'string' && process.env.USERNAME !== '' ? process.env.USERNAME : 'unknown';
  return name;
}

export function importMarkdown(store, paths, options = {}) {
  const dir = assertInside(paths.root, options.dir ?? paths.markdown);
  // 8.6.144: an explicitly given directory that does not exist (or is a file) used to be walked to zero files and
  // reported as a successful import (`imported 0 · skipped 0 · errors 0`, exit 0) — a typo'd --dir looked like
  // "nothing to import". The peer-format bridge already refuses this (`not a directory: <dir>`); the projection
  // import now refuses it the same way. The default projection directory stays lenient: before the first export it
  // simply does not exist yet, and importing from it then means there is nothing to import.
  if (options.dir !== undefined && (!existsSync(dir) || !statSync(dir).isDirectory())) {
    throw new Error(`not a directory: ${dir}`);
  }
  const fallbackScopeKey = options.scopeKey ?? 'workspace:imported';
  const fallbackScopeLabel = options.scopeLabel ?? 'imported';
  let imported = 0;
  let skipped = 0;
  const errors = [];
  const batch = [];
  const batchFiles = [];
  const batchArchived = [];
  // 8.6.46 (round 88): a document exported from an archived entry carries `archived: true`. writeMany has no archived
  // input, so after the rows are written they are set aside through the Store's own archive() — keeping its audit
  // line and the archived_at column — using the ids writeMany returns in the same order as the entries.
  const restoreArchived = (written, writtenFiles, archivedFlags, ids) => {
    for (let i = 0; i < written.length; i += 1) {
      if (!archivedFlags[i]) continue;
      try {
        store.archive(ids[i], true, { actor: 'import', reason: 'archived state restored from the exported document' });
      } catch (error) {
        errors.push({ file: writtenFiles[i], error: `archived state could not be restored: ${String(error?.message ?? error)}` });
      }
    }
  };
  const flush = () => {
    if (batch.length === 0) return;
    const entries = batch.splice(0, batch.length);
    const filesInBatch = batchFiles.splice(0, batchFiles.length);
    const archivedFlags = batchArchived.splice(0, batchArchived.length);
    try {
      const ids = store.writeMany(entries, { source: 'import' });
      imported += entries.length;
      restoreArchived(entries, filesInBatch, archivedFlags, ids);
      return;
    } catch (error) {
      // 8.6.45 (reviewer-r87 N1): a Store refusal from any one document (body cleaned to empty, a secret under the
      // reject policy, …) used to roll back the whole ≤200-entry batch, report one '<batch>' error and still count
      // every queued document as imported. Retry the batch file by file so only the offending document is reported —
      // under its own path — its clean siblings still import, and imported counts the rows that were actually written.
      if (entries.length === 1) {
        errors.push({ file: filesInBatch[0], error: String(error?.message ?? error) });
        return;
      }
    }
    for (let i = 0; i < entries.length; i += 1) {
      try {
        const ids = store.writeMany([entries[i]], { source: 'import' });
        imported += 1;
        restoreArchived([entries[i]], [filesInBatch[i]], [archivedFlags[i]], ids);
      } catch (singleError) {
        errors.push({ file: filesInBatch[i], error: String(singleError?.message ?? singleError) });
      }
    }
  };
  const walked = walkMarkdown(dir);
  // 8.6.159: every directory the walk could not read is reported as a per-directory error entry (non-fatal, like the
  // truncation note below). It used to be swallowed by the walker: an ACL-denied subdirectory simply vanished and the
  // import still answered `errors: []`.
  for (const problem of walked.problems) errors.push(problem);
  if (walked.truncated) {
    // 8.6.146: report what the bounded walk left unexamined instead of returning a silent zero. The entry names the
    // directory that was imported; like the other per-file errors it is non-fatal (exit stays 0, the reached files
    // are still imported) and the plain CLI prints it to stderr under the `errors N` summary.
    errors.push({
      file: dir,
      error: 'not every markdown file under this directory was examined: the import walker stops at 4 directory levels or once more than 1000 files have been listed',
    });
  }
  for (const file of walked.files) {
    try {
      const parsed = fromMarkdown(readFileSync(file, 'utf8'));
      if (parsed === undefined || typeof parsed.body !== 'string') {
        skipped += 1;
        continue;
      }
      const front = parsed.front;
      // 8.6.217 (round 270): the document header is validated. A front-matter note without a title (or with an
      // explicit null title) is still treated as a foreign document and skipped silently, but a present title of
      // another type is a malformed document and is reported instead of vanishing behind skipped + errors [].
      if (front.title === undefined || front.title === null) {
        skipped += 1;
        continue;
      }
      if (typeof front.title !== 'string') {
        errors.push({ file, error: 'title must be a string' });
        skipped += 1;
        continue;
      }
      // 8.6.46 (round 88): documents exported before this release from a forgotten (soft-deleted) entry carry
      // status: "deleted". Importing them turned a tombstone back into an active entry; skip it like a foreign
      // document (counted in skipped, not an error). New exports do not write tombstones at all.
      // 8.6.47 (round 89, reviewer-r89 N1): the same goes for status "superseded" (a merged-away source) — not a live
      // memory, and importing it turned closed history into a live entry again.
      if (front.status === 'deleted' || front.status === 'superseded') {
        skipped += 1;
        continue;
      }
      // 8.6.217 (round 270): a present status must be a string (a number imported as active), and a present format
      // must be 1 or 2 — the parser reads any number >= 2 with the current format's rules, so format: 3 was
      // silently misread as format 2 and a string "2" fell back to the legacy format 1.
      if (front.status !== undefined && front.status !== null && typeof front.status !== 'string') {
        errors.push({ file, error: 'status must be a string' });
        skipped += 1;
        continue;
      }
      if (front.format !== undefined && front.format !== null && front.format !== 1 && front.format !== 2) {
        errors.push({ file, error: 'format must be 1 or 2' });
        skipped += 1;
        continue;
      }
      // 8.6.216 (round 269): the envelope fields the importer reads are validated when present. A typo'd scope
      // ("workspce") or a numeric scope used to fall back to workspace, a non-string scope_key silently landed the
      // entry in the fallback bucket, a non-boolean archived / pinned imported active / unpinned, and a non-string
      // evidence_quote / source_ref / path dropped the quote, citation or ancestry. Missing / null keeps the legacy
      // defaults (workspace, fallbackScopeKey, active, unpinned, no quote); anything else wrong refuses the file.
      if (front.scope !== undefined && front.scope !== null && (typeof front.scope !== 'string' || !SCOPE_KINDS.includes(front.scope))) {
        errors.push({ file, error: 'scope must be one of session, workspace, project or global' });
        skipped += 1;
        continue;
      }
      if (front.scope_key !== undefined && front.scope_key !== null && (typeof front.scope_key !== 'string' || front.scope_key.length === 0)) {
        errors.push({ file, error: 'scope_key must be a non-empty string' });
        skipped += 1;
        continue;
      }
      const archivedProblem = booleanProblem('archived', front.archived);
      if (archivedProblem !== undefined) {
        errors.push({ file, error: archivedProblem });
        skipped += 1;
        continue;
      }
      const pinnedProblem = booleanProblem('pinned', front.pinned);
      if (pinnedProblem !== undefined) {
        errors.push({ file, error: pinnedProblem });
        skipped += 1;
        continue;
      }
      const quoteProblem = stringProblem('evidence_quote', front.evidence_quote);
      if (quoteProblem !== undefined) {
        errors.push({ file, error: quoteProblem });
        skipped += 1;
        continue;
      }
      const sourceRefProblem = stringProblem('source_ref', front.source_ref);
      if (sourceRefProblem !== undefined) {
        errors.push({ file, error: sourceRefProblem });
        skipped += 1;
        continue;
      }
      const pathProblem = stringProblem('path', front.path);
      if (pathProblem !== undefined) {
        errors.push({ file, error: pathProblem });
        skipped += 1;
        continue;
      }
      const validFromProblem = finiteNumberProblem('valid_from', front.valid_from);
      if (validFromProblem !== undefined) {
        errors.push({ file, error: validFromProblem });
        skipped += 1;
        continue;
      }
      const validToProblem = finiteNumberProblem('valid_to', front.valid_to);
      if (validToProblem !== undefined) {
        errors.push({ file, error: validToProblem });
        skipped += 1;
        continue;
      }
      // Trust the document about where it came from; fall back only when the
      // file predates the scope fields.
      const scope = SCOPE_KINDS.includes(front.scope) ? front.scope : 'workspace';
      const scopeKey =
        typeof front.scope_key === 'string' && front.scope_key.length > 0
          ? front.scope_key
          : fallbackScopeKey;
      // 8.6.218 (round 271): the scope key must belong to the scope. Every key in this codebase is `<kind>:...`
      // (session:<id>, workspace:<hash>, project:<hash>, global:); before this, scope: "global" without a key landed
      // in the caller's workspace fallback bucket, scope: "workspace" with scope_key "global:" imported into the
      // global bucket while calling itself a workspace entry, and a project: key without a scope line resolved to the
      // workspace default with a project key. Keyless legacy documents still use the fallback key when it carries the
      // default workspace prefix.
      if (!scopeKey.startsWith(`${scope}:`)) {
        errors.push({ file, error: `scope_key must start with "${scope}:"` });
        skipped += 1;
        continue;
      }
      // 8.6.44 (round 86): read back the class-specific fields toMarkdown now writes. A document from an older export
      // simply has none of these lines and imports with the same defaults as before. Boundary exceptions containing a
      // line break are a legacy shape the Store refuses in any new revision (8.6.42/8.6.43): report that one file and
      // skip it, instead of letting it poison the whole ≤200-entry batch as a '<batch>' error.
      const importedClass = typeof front.class === 'string' ? front.class : undefined;
      // 8.6.215 (round 268): a named class must be one of the three classes; missing / null keeps the legacy episode
      // default of documents written before class existed. An unknown or non-string class used to reach Store.write,
      // which stores anything not boundary / procedure as an episode — a typo like "boundry" silently turned a
      // boundary document into an episode and dropped its when_condition / strength / exceptions.
      if (front.class !== undefined && front.class !== null && (typeof front.class !== 'string' || !GENERATED_CLASSES.includes(front.class))) {
        errors.push({ file, error: 'class must be episode, boundary or procedure' });
        skipped += 1;
        continue;
      }
      // 8.6.214 (round 267): tags / entities are list fields on every class; a present value must be an array of
      // strings (a malformed JSON array now arrives here as raw text instead of []).
      const tagsProblem = arrayOfStringsProblem('tags', front.tags);
      if (tagsProblem !== undefined) {
        errors.push({ file, error: tagsProblem });
        skipped += 1;
        continue;
      }
      const entitiesProblem = arrayOfStringsProblem('entities', front.entities);
      if (entitiesProblem !== undefined) {
        errors.push({ file, error: entitiesProblem });
        skipped += 1;
        continue;
      }
      // 8.6.220 (round 273): aliases are a list field like tags / entities; a present value must be an array of
      // strings (fromMarkdown keeps a malformed bracket value as raw text, and null is a present non-array).
      const aliasesProblem = arrayOfStringsProblem('aliases', front.aliases);
      if (aliasesProblem !== undefined) {
        errors.push({ file, error: aliasesProblem });
        skipped += 1;
        continue;
      }
      // 8.6.212 (round 265): restore only the validated structural lineage subset; the import's own derivesFrom record
      // below is written after it and is never replaced by the document's lineage.
      const restoredLineage = structuralLineage(front.lineage);
      const importedFields = {};
      // 8.6.236 (round 291): carry the validated event-time interval into writeMany (which already stores validFrom /
      // validTo). Missing / null stays absent so older documents keep the legacy import-time / open-ended default.
      if (typeof front.valid_from === 'number' && Number.isFinite(front.valid_from)) importedFields.validFrom = front.valid_from;
      if (typeof front.valid_to === 'number' && Number.isFinite(front.valid_to)) importedFields.validTo = front.valid_to;
      // 8.6.215 (round 268): class-specific text fields must be strings when present (a number / array / object was
      // silently dropped before: when_condition: 5, goal: 12345, attempt: 7, verify_cmd: true, next: false).
      const whenProblem = stringProblem('when_condition', front.when_condition);
      if (whenProblem !== undefined) {
        errors.push({ file, error: whenProblem });
        skipped += 1;
        continue;
      }
      if (typeof front.when_condition === 'string' && front.when_condition.length > 0) importedFields.whenCondition = front.when_condition;
      if (importedClass === 'boundary') {
        // 8.6.213 (round 266): a present exceptions field must be an array of strings. The old map(String) coerced
        // [null, 123, true, {"x":1}] into ["null","123","true","[object Object]"], and a present non-array was silently
        // dropped — while boundary algebra (8.6.210), the host tools and the MCP write facade refuse those items.
        // 8.6.214 (round 267): the shared helper also catches the malformed JSON array fromMarkdown used to hide as [].
        const exceptionsProblem = arrayOfStringsProblem('exceptions', front.exceptions);
        if (exceptionsProblem !== undefined) {
          errors.push({ file, error: exceptionsProblem });
          skipped += 1;
          continue;
        }
        const exceptions = Array.isArray(front.exceptions) ? front.exceptions.slice() : [];
        if (hasLineBreakExceptions(exceptions)) {
          errors.push({ file, error: SINGLE_LINE_EXCEPTIONS_MESSAGE });
          skipped += 1;
          continue;
        }
        // 8.6.215 (round 268): a present strength must be one of the three ranks; it used to fall back to 'hard' on
        // any other value, silently strengthening a rule written as soft / advisory with a typo (or a number).
        if (front.strength !== undefined && front.strength !== null && front.strength !== 'hard' && front.strength !== 'soft' && front.strength !== 'advisory') {
          errors.push({ file, error: 'strength must be hard, soft or advisory' });
          skipped += 1;
          continue;
        }
        importedFields.strength = front.strength === 'soft' || front.strength === 'advisory' ? front.strength : 'hard';
        importedFields.exceptions = exceptions;
      } else if (importedClass === 'procedure') {
        // 8.6.213 (round 266): same rule for a procedure's steps; the old map(String) stored ["ok", 5, null] as
        // ["ok","5","null"] and a present non-array was silently dropped.
        // 8.6.214 (round 267): uses the shared helper, which also refuses a malformed JSON array kept as raw text.
        const stepsProblem = arrayOfStringsProblem('steps', front.steps);
        if (stepsProblem !== undefined) {
          errors.push({ file, error: stepsProblem });
          skipped += 1;
          continue;
        }
        const goalProblem = stringProblem('goal', front.goal);
        if (goalProblem !== undefined) {
          errors.push({ file, error: goalProblem });
          skipped += 1;
          continue;
        }
        const outcomeKeyProblem = stringProblem('outcome_key', front.outcome_key);
        if (outcomeKeyProblem !== undefined) {
          errors.push({ file, error: outcomeKeyProblem });
          skipped += 1;
          continue;
        }
        const verifyCmdProblem = stringProblem('verify_cmd', front.verify_cmd);
        if (verifyCmdProblem !== undefined) {
          errors.push({ file, error: verifyCmdProblem });
          skipped += 1;
          continue;
        }
        if (typeof front.goal === 'string') importedFields.goal = front.goal;
        if (typeof front.outcome_key === 'string') importedFields.outcomeKey = front.outcome_key;
        if (Array.isArray(front.steps)) importedFields.steps = front.steps.slice();
        if (typeof front.verify_cmd === 'string') importedFields.verifyCmd = front.verify_cmd;
      } else if (importedClass === 'episode') {
        const attemptProblem = stringProblem('attempt', front.attempt);
        if (attemptProblem !== undefined) {
          errors.push({ file, error: attemptProblem });
          skipped += 1;
          continue;
        }
        const outcomeProblem = stringProblem('outcome', front.outcome);
        if (outcomeProblem !== undefined) {
          errors.push({ file, error: outcomeProblem });
          skipped += 1;
          continue;
        }
        const nextProblem = stringProblem('next', front.next);
        if (nextProblem !== undefined) {
          errors.push({ file, error: nextProblem });
          skipped += 1;
          continue;
        }
        if (typeof front.attempt === 'string') importedFields.attempt = front.attempt;
        if (typeof front.outcome === 'string') importedFields.outcome = front.outcome;
        if (typeof front.next === 'string') importedFields.next = front.next;
      }
      batch.push({
          scope,
        scopeKey,
        scopeLabel: scopeKey === fallbackScopeKey ? fallbackScopeLabel : scopeKey,
        title: front.title,
        body: parsed.body,
        tags: Array.isArray(front.tags) ? front.tags : [],
        entities: Array.isArray(front.entities) ? front.entities : [],
        aliases: Array.isArray(front.aliases) ? front.aliases : [],
        status: 'active',
        class: importedClass,
        ...importedFields,
        trustSource: 'import',
        pinned: front.pinned === true,
        sourceRef: typeof parsed.front.source_ref === 'string' ? parsed.front.source_ref : undefined,
        // 8.6.46 (round 88): the generated `> Evidence: “…quote…”` trailer is read back as the entry's evidence quote
        // again (it used to be display-only and every imported entry got quote "" next to the import note).
        evidence: { note: `imported from ${file}`, ...(typeof parsed.evidenceQuote === 'string' && parsed.evidenceQuote.length > 0 ? { quote: parsed.evidenceQuote } : {}) },
        // Where it entered this store. An import has no session to inherit a chain from, so it is attributed to the CLI
        // origin on this device — that is the truth about where it came from, and the exporting machine's own location is
        // kept beside it as originPath rather than adopted as if it were here.
        ...(() => {
          const chain = resolveChain({ origin: { kind: 'cli', key: importOriginKey(), label: 'import (markdown)' }, workspaceKey: scopeKey, workspaceLabel: scopeKey });
          return { path: chain.path, nodeId: chain.nodeId, provenance: chain.chain };
        })(),

        // The chain this entry gets is its own, computed here. The exported one travels as ancestry.
        lineage: {
          ...(restoredLineage ?? {}),
          derivesFrom: {
            kind: 'import',
            file,
            originPath: typeof parsed.front.path === 'string' ? parsed.front.path : null,
          },
        },
      });
      batchFiles.push(file);
      batchArchived.push(front.archived === true);
      if (batch.length >= 200) flush();
    } catch (error) {
      errors.push({ file, error: String(error?.message ?? error) });
    }
  }
  flush();
  return { imported, skipped, errors };
}

/**
 * 8.6.54 (round 96, reviewer-r93 N1): list candidate stale generated documents by reading only the directories where
 * the exporter can place generated documents: `<markdown>/<safeName(scope)>/<safeName(class)>/` for every supported
 * scope and class. Unlike the import walker there is NO file-count or depth cap, so a later scope/class directory is
 * never skipped just because an earlier one holds more than 1000 documents. Each candidate is still checked by
 * fromMarkdown + isGeneratedDocumentAt before anything is unlinked; directories that do not exist are skipped.
 *
 * 8.6.56 (round 98, reviewer-r94 FIX-3/FIX-4): pruning follows only REAL directories and regular files inside the
 * markdown projection root. A scope/class directory whose real path leaves `realpath(paths.markdown)` (a junction or
 * symlink pointing outside) is skipped entirely, and a candidate must be a regular file (lstat) whose real path is
 * still inside the root — directory links are never traversed and a file symlink is never followed or unlinked
 * through its target. On case-insensitive filesystems `.MD` is the same projection file as `.md`.
 * @param paths - layout paths.
 * @returns candidate file paths.
 */
function generatedDocumentFiles(paths) {
  const out = [];
  let rootReal;
  try {
    rootReal = realpathSync(paths.markdown);
  } catch {
    return out;
  }
  const fold = (value) => (CASE_INSENSITIVE_PATHS ? value.toLowerCase() : value);
  const rootKey = fold(rootReal);
  const rootPrefix = rootKey.endsWith(sep) ? rootKey : rootKey + sep;
  const contained = (real) => {
    const key = fold(real);
    return key === rootKey || key.startsWith(rootPrefix);
  };
  for (const scope of SCOPE_KINDS) {
    for (const cls of GENERATED_CLASSES) {
      const dir = join(paths.markdown, safeName(scope), safeName(cls));
      let dirReal;
      try {
        dirReal = realpathSync(dir);
      } catch {
        continue;
      }
      if (!contained(dirReal)) continue;
      let names;
      try {
        names = readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        const isMarkdown = CASE_INSENSITIVE_PATHS ? name.toLowerCase().endsWith('.md') : name.endsWith('.md');
        if (!isMarkdown) continue;
        const file = join(dir, name);
        let info;
        try {
          info = lstatSync(file);
        } catch {
          continue;
        }
        if (!info.isFile()) continue;
        let fileReal;
        try {
          fileReal = realpathSync(file);
        } catch {
          continue;
        }
        if (!contained(fileReal)) continue;
        out.push(file);
      }
    }
  }
  return out;
}

/**
 * Recursively list `.md` files for importMarkdown, bounded so a huge directory cannot stall a
 * tool call (depth 4, 1000 files). Export pruning does NOT use this walker: it uses generatedDocumentFiles, which
 * has no count cap and only visits the generated scope/class directories.
 *
 * 8.6.146: the bound used to be silent — a directory the guard turned away was simply never examined and the import
 * still reported `errors 0`. The walker now also reports whether that happened (`truncated`) so importMarkdown can
 * say so; the bound itself is unchanged.
 *
 * 8.6.159 (round 209): the walker follows the same rule as the peer importers and the stale-document pruner — it
 * inspects directory entries themselves (`readdirSync(..., { withFileTypes: true })`) instead of calling `statSync` on
 * every child. `statSync` follows links, so a junction/symlink placed inside the import root was descended into even
 * when it pointed outside the memory root, and a linked `.md` file outside was read and imported (observed: a
 * directory junction under `paths.root` imported the outside document `outside loan document`). Only real directories
 * are descended and only real regular `.md` files are listed; links are skipped, never followed. A directory that
 * cannot be read is returned in `problems` (except a missing root, which is the ordinary "not exported yet" state of
 * the default projection directory) so importMarkdown reports it in `errors` instead of silently dropping its files.
 * @param dir - root directory.
 * @returns `{files, truncated, problems}` — the paths found, whether any directory or file was left unexamined by the
 *   bound, and `{file, error}` entries for directories that could not be listed.
 */
function walkMarkdown(dir) {
  const out = [];
  const problems = [];
  let truncated = false;
  const isMarkdownName = (name) => (CASE_INSENSITIVE_PATHS ? name.toLowerCase().endsWith('.md') : name.endsWith('.md'));
  const visit = (current, depth) => {
    if (depth > 4 || out.length > 1000) {
      truncated = true;
      return;
    }
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch (error) {
      // The default projection directory often does not exist before the first export; that is not a problem to report.
      if (current === dir && error?.code === 'ENOENT') return;
      problems.push({ file: current, error: `cannot read directory: ${String(error?.message ?? error)}` });
      return;
    }
    for (const entry of entries) {
      // 8.6.159: never follow a symlink or junction out of the import root (Dirent.isDirectory()/isFile() are false
      // for links; the explicit check keeps that intent readable if a platform ever reports a link differently).
      if (entry.isSymbolicLink()) continue;
      const full = join(current, entry.name);
      if (entry.isDirectory()) visit(full, depth + 1);
      else if (entry.isFile() && isMarkdownName(entry.name)) out.push(full);
    }
  };
  visit(dir, 0);
  return { files: out, truncated, problems };
}

/**
 * Keep a file name safe on every platform.
 * @param value - raw name.
 * @returns a name without separators or reserved characters.
 */
function safeName(value) {
  return String(value ?? 'unknown').replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'unknown';
}

import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * Content ownership: the model decides content, tools do bookkeeping.
 *
 * `docs/CONTENT-OWNERSHIP.md` states the rule. This file makes it enforceable, because a rule that lives only in
 * prose survives exactly until the next person writes a helpful `shorten()`.
 *
 * ## The rule has two halves, and they need two detectors
 *
 * 1. **A tool must not rewrite content deterministically** — no shorten, truncate, summarise, auto-merge.
 *    Detected by identifier.
 * 2. **A tool must not initiate model processing of content** — the model calls the tool, never the reverse.
 *    A plugin that fires its own model call over a prefiltered window has taken the decision away from the model
 *    that has the context; that is how v1 produced a memory splicing two clauses of one sentence.
 *
 * Both halves are needed. Deleting `shorten()` while leaving a background extractor in place fixes the smaller
 * problem. The scan found exactly that: the first draft of this file only checked half one.
 *
 * ## What is deliberately not flagged
 *
 * Retrieval-side work is mechanical: tokenising, scoring, ranking, Jaccard. Sending a *query* to a model to expand
 * it is retrieval too — it rewrites what is being asked for, not what is remembered.
 */

const ROOT = new URL('../../src/host/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** Identifiers that indicate a tool is rewriting content. */
const REWRITE = /\b(shorten|truncate|summariz|autoMerge|autoSplit|autoCompact|autoSummary|condense)\w*\s*\(/gi;

/**
 * How a plugin takes model processing into its own hands.
 *
 * Measured against the code rather than guessed: the first version of this pattern matched only `llm.stream` and
 * reported four files as "allowed but not calling a model", which was wrong — they call `complete({...})`, a
 * function handed to them by the model route.
 */
const SELF_DIRECTED_MODEL = /\b(completeViaHost|callModel|callComplete|complete|llm\.(?:stream|complete))\s*[.(]/g;

/** Blanks out comments: prose about a function is not a call to it. */
const withoutComments = (source) =>
  source.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' ')).replace(/\/\/[^\n]*/g, ' ');

function walk(dir) {
  const out = [];
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) out.push(...walk(path));
    else if (name.endsWith('.js')) out.push(path);
  }
  return out;
}
const relative = (path) => path.replace(/\\/g, '/').split('/src/host/')[1] ?? path;

/**
 * Content-rewriting debt: files that rewrite meaning without a model.
 *
 * `store/compact.js` was the first entry and is now gone: `shortenBody()` cut a body down to 16% by position, which
 * is exactly the operation the rule forbids. The list stays because the guard reads it — an empty map means "no
 * file in src/host rewrites content", and that is the state v2 is trying to reach.
 */
const REWRITE_DEBT = new Map([
  ['capture/capture.js', 'summarize() trims a session transcript into a digest before handing it on — same pipeline'],
]);

/** Files where a rewriting identifier is measured and found harmless. */
const REWRITE_HARMLESS = new Map([
  [
    'store/activity.js',
    'summarize() counts audit events for the panel feed; it returns numbers, never text — the name misleads',
  ],
]);

/**
 * Self-directed model debt: files that start a model call over content on their own.
 * Both are the v1 extraction pipeline; v2 replaces it with the working model calling `loci_record`.
 */
const MODEL_DEBT = new Map([
  ['extract/extractor.js', 'background extraction decides what to take from a conversation — v2 deletes this file'],
  ['record/curator.js', 'curate() runs a plugin-initiated model call over a prefiltered window — v2 deletes this'],
  [
    'index.js',
    'wires callModel for the curator (background extraction) and complete for recall assist — both go in v2',
  ],
]);

/**
 * Files that reach a model for reasons the rule permits, with the reason.
 * These are not debt: they rewrite what is being asked for, build plumbing, or measure — never content.
 */
const MODEL_ALLOWED = new Map([
  ['recall/rewrite.js', 'rewrites the search query when a phrase misses; the query is not memory content'],
  ['record/probe.js', 'probes whether a model route is usable; sends no memory content'],
  ['record/model-route.js', 'builds the completion function other modules call; it decides nothing itself'],
  ['tools/answer-eval.js', 'evaluation harness that drives a model to measure recall quality'],
]);

const scan = (pattern) => {
  const hits = new Map();
  for (const path of walk(ROOT)) {
    const name = relative(path);
    const source = withoutComments(readFileSync(path, 'utf8'));
    const probe = new RegExp(pattern.source, pattern.flags);
    const matches = [...source.matchAll(probe)];
    if (matches.length > 0) hits.set(name, matches.map((match) => match[0].trim()));
  }
  return hits;
};

// ---------------------------------------------------------------- half one: deterministic rewriting

test('no file outside the rewrite-debt list rewrites content deterministically', () => {
  const hits = scan(REWRITE);
  const offenders = [...hits.keys()].filter((name) => !REWRITE_DEBT.has(name) && !REWRITE_HARMLESS.has(name));
  assert.deepEqual(
    offenders,
    [],
    `these rewrite content without a model, which docs/CONTENT-OWNERSHIP.md forbids: ${offenders
      .map((name) => `${name} (${hits.get(name).join(', ')})`)
      .join('; ')}`,
  );
});

test('every rewrite-debt entry still offends — a cleaned file must drop its exemption', () => {
  // Exact-set property, not a size cap: a cap is satisfied by swapping one debt for another.
  const hits = scan(REWRITE);
  const stale = [...REWRITE_DEBT.keys()].filter((name) => !hits.has(name));
  assert.deepEqual(stale, [], `listed as rewrite debt but no longer offending — delete these entries: ${stale.join(', ')}`);
});

// ---------------------------------------------------------------- half two: self-directed model calls

test('no file outside the model-debt list starts its own model call', () => {
  const hits = scan(SELF_DIRECTED_MODEL);
  const offenders = [...hits.keys()].filter((name) => !MODEL_DEBT.has(name) && !MODEL_ALLOWED.has(name));
  assert.deepEqual(
    offenders,
    [],
    `these decide content with a model call the plugin started, which the rule forbids: ${offenders
      .map((name) => `${name} (${hits.get(name).join(', ')})`)
      .join('; ')}`,
  );
});

test('every model-debt entry still offends, and every allowance still has a call to justify', () => {
  const hits = scan(SELF_DIRECTED_MODEL);
  const staleDebt = [...MODEL_DEBT.keys()].filter((name) => !hits.has(name));
  assert.deepEqual(staleDebt, [], `listed as model debt but no longer calling a model — delete: ${staleDebt.join(', ')}`);

  const pointless = [...MODEL_ALLOWED.keys()].filter((name) => !hits.has(name));
  assert.deepEqual(
    pointless,
    [],
    `allowed to call a model but does not — remove the allowance so it cannot cover a future call: ${pointless.join(', ')}`,
  );
});

test('every allowance carries evidence, not an assertion', () => {
  for (const [name, reason] of [...REWRITE_DEBT, ...REWRITE_HARMLESS, ...MODEL_DEBT, ...MODEL_ALLOWED]) {
    assert.ok(typeof reason === 'string' && reason.length >= 30, `${name} needs a real reason`);
  }
});

test('the allowlists name files that exist', () => {
  const missing = [];
  for (const name of [...REWRITE_DEBT.keys(), ...REWRITE_HARMLESS.keys(), ...MODEL_DEBT.keys(), ...MODEL_ALLOWED.keys()]) {
    try {
      statSync(join(ROOT, name));
    } catch {
      missing.push(name);
    }
  }
  assert.deepEqual(missing, [], `the allowlists name files that no longer exist: ${missing.join(', ')}`);
});

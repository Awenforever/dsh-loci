/**
 * `/loci` — the human-facing surface for the store.
 *
 * Commands run against the Host without creating a model message, which is the
 * point: checking what is remembered should cost no tokens.
 * @module dsh-loci/commands
 */
import { runDoctor, formatDoctor } from './doctor.js';
import { readFileSync } from 'node:fs';
import { exportMarkdown } from './store/export.js';
import { search } from './store/search.js';
import { resolveScopes, readScopeKeys } from './scope.js';
import { parseAsOfInstant } from './asof.js';
import { formatDate } from './inject/index-section.js';
// 8.6.173 (round 222): `/loci search` and `/loci review` are plain-text human lines too; stored titles can carry
// newlines/tabs/ANSI (legacy rows or direct writes), so fold each title with the same outlineFragment the CLI title
// lines use since 8.6.167/8.6.168 before interpolating it into a single-line label.
import { outlineFragment } from './store/procedure-tree.js';

// 8.6.118: the declared host range lives in package.json (one home; scripts/cli.mjs reads the same field). Reading it
// here lets `/loci doctor` judge the recorded host version exactly as `dsh-loci doctor` does, instead of passing no
// range at all (which degraded every outside-range store to "range not parsed; assumed fine" on the slash surface).
const DOCTOR_ENGINES = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).engines;

/** Help text shown by `/loci` and `/loci help`. */
const HELP = [
  'loci <command>',
  '  stats            counts, budget use, channel health',
  '  doctor           health checks with a three-state verdict',
  '  search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...   search the store',
  '                   --class keeps one class; --tag (repeatable) keeps entries carrying every named tag',
  '                   --all searches every scope; --as-of reads the revision current at an ISO 8601 instant',
  '                   --scope narrows to one scope kind (session, workspace, project or global); not with --all',
  '                   --limit 1..50 sets how many hits are returned (default 10; hasMore says more matched)',
  '                   --cursor <token> continues a previous page: when more hits exist the answer ends with a',
  '                   next cursor: <token> line (or --cursor=<token>); reuse it with the same query, scope and',
  '                   filters (--limit may change); an invalid or mismatched cursor is refused',
  '  review           what the library withheld, and what a person archived',
  '  export           write the Markdown projection',
  '  maintenance      run one maintenance pass now',
].join('\n');

/**
 * Register the command.
 * @param ctx - plugin context.
 * @param deps - `store`, `paths`, `config`, `log`.
 * @returns disposer.
 */
export function registerCommands(ctx, deps) {
  const commands = ctx.get('commands');
  if (commands?.register === undefined) {
    deps.log?.info?.('loci: no commands service; /loci is not mounted (tools still work)');
    return () => {};
  }
  const { store, paths, config, sessionDescendants } = deps;

  const definition = {
    // The menu shows this beside the name, so it says what the command is for in the words a person uses; the hint below it stays short,
    // because it is the one line that has to fit under a narrow column.
    description: 'Inspect, search, export, or maintain this project\'s memory',
    input: { hint: 'stats | search <query> | review | export | doctor' },
    handler: async ({ rawInput, agent } = {}) => {
      const input = String(rawInput ?? '').trim();
      const [verb, ...rest] = input.split(/\s+/);
      const session = agent?.session;
      const scopes = resolveScopes({
        sessionId: session?.id,
        cwd: session?.header?.cwd,
        sessionIds: typeof sessionDescendants === 'function' ? sessionDescendants(session?.id) : undefined,
      });
      const scopeKeys = readScopeKeys(scopes, { includeGlobal: true });
      const verbName = (verb ?? '').toLowerCase() || 'help';
      try {
        // 8.6.103: the no-argument subcommands used to ignore whatever followed the verb — `/loci export --bogus` wrote the
        // Markdown projection and `/loci maintenance --bogus` ran a maintenance pass. Each one now refuses unexpected
        // arguments before doing any work. An unknown verb is an error with the help text instead of a silent help dump;
        // empty input, `help`, `--help` and `-h` still return the help as a success.
        const unexpected = (name, token) => ({ kind: 'error', text: `${name}: unexpected argument ${token}\nusage: /loci ${name}` });
        switch (verbName) {
          case 'stats': {
            if (rest.length > 0) return unexpected('stats', rest[0]);
            const stats = store.stats({ scopeKeys });
            const statuses = Object.entries(stats.byStatus).map(([key, count]) => `${key}=${count}`).join(' ');
            const kinds = Object.entries(stats.byKind).map(([key, count]) => `${key}=${count}`).join(' ');
            return {
              kind: 'success',
              text: [
                `store: ${stats.memoryRoot}`,
                `schema v${stats.schemaVersion} · index rev ${stats.indexRev} · ${stats.revisions} revisions · ${stats.dbBytes} bytes`,
                `status: ${statuses || 'empty'}`,
                `class: ${kinds || 'empty'}`,
                // 8.6.89: withheld is the quarantine gate (instruction-like AND index-echo flags), and such entries stay
                // out of recall, search and injection — the two older labels ("instruction-shaped", "kept out of recall")
                // described only half of the gate. Same wording family as the CLI stats line.
                `withheld: ${stats.withheld} (instruction-like or index-echo; kept out of recall, search and injection)`,
                `last injection: ${stats.lastInjection === null ? 'none yet' : `${stats.lastInjection.bytes} bytes (${stats.lastInjection.listed} listed, ${stats.lastInjection.hidden} hidden)`}`,
              ].join('\n'),
            };
          }
          case 'doctor': {
            if (rest.length > 0) return unexpected('doctor', rest[0]);
            // 8.6.118: run the checks once and use that one report for both the verdict and the text. The old line
            // called runDoctor twice — two full health/duplicate/filesystem passes per `/loci doctor`, and the kind
            // could in principle disagree with the printed report. engines is the shipped manifest's range, so the
            // host row warns when the recorded host is outside it (matching the CLI doctor).
            const report = runDoctor({ store, paths, config, engines: DOCTOR_ENGINES });
            return { kind: report.status === 'fail' ? 'error' : 'success', text: formatDoctor(report) };
          }
          case 'search': {
            // 8.6.97: the same two structured filters the CLI learned in 8.6.96, read from the slash arguments:
            // --class <episode|boundary|procedure> (at most once, case-insensitive) and repeatable --tag <tag> (every
            // named tag must be present — search()'s AND tag filter). 8.6.99 adds the CLI's two other search options:
            // --all (every scope in the store, not just this project's read set) and --as-of <iso> (the revision that
            // was current at an ISO 8601 instant, strict parser shared with the CLI search / host tools / API).
            // 8.6.101 adds the MCP `loci_search` scope argument to this surface: --scope <session|workspace|project|global>
            // narrows the read set to one scope kind with readScopeKeys(scopes, { scope }) — the same keys the MCP
            // `scope` argument reads (that kind plus the global key, except for `global` itself). It contradicts --all
            // (every scope in the store) and the two are refused together rather than one silently winning.
            // 8.6.102 adds --limit <1-50> (default 10): the slash search used to dead-end at ten hits with hasMore=true
            // and no way to ask for more; the range matches the MCP loci_search `limit` argument.
            // `--name value` and `--name=value` work; option values never join the query text. A missing value (end of
            // input or another flag follows) is refused rather than silently dropped, like the CLI.
            // 8.6.112: --cursor <token> continues a page returned by a previous /loci search. The slash search used to
            // dead-end when hasMore stayed true above --limit's ceiling; it now prints `next cursor: <token>` as the
            // last line while more hits exist and accepts that token back (same query, read set and filters; --limit
            // may change) exactly like the CLI (8.6.109) and MCP loci_search. A rejected cursor is an error, never an
            // empty page: search() reports cursor-invalid for an undecodable token on any query and cursor-mismatch
            // for a token from another query / read set / filter set (both refused below with the CLI's wording).
            const SEARCH_USAGE = 'usage: /loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
            const queryParts = [];
            const classValues = [];
            const rawTags = [];
            const asOfValues = [];
            const scopeValues = [];
            const limitValues = [];
            const cursorValues = [];
            let searchAll = false;
            for (let index = 0; index < rest.length; index += 1) {
              const token = rest[index];
              const isClass = token === '--class' || token.startsWith('--class=');
              const isTag = token === '--tag' || token.startsWith('--tag=');
              const isAsOf = token === '--as-of' || token.startsWith('--as-of=');
              const isScope = token === '--scope' || token.startsWith('--scope=');
              const isLimit = token === '--limit' || token.startsWith('--limit=');
              const isCursor = token === '--cursor' || token.startsWith('--cursor=');
              if (isClass || isTag || isAsOf || isScope || isLimit || isCursor) {
                const name = isClass ? 'class' : isTag ? 'tag' : isAsOf ? 'as-of' : isScope ? 'scope' : isLimit ? 'limit' : 'cursor';
                let value;
                if (token === `--${name}`) {
                  value = rest[index + 1];
                  if (value === undefined || value.startsWith('--')) value = '';
                  else index += 1;
                } else {
                  value = token.slice(name.length + 3);
                }
                if (isClass) classValues.push(value);
                else if (isTag) rawTags.push(value);
                else if (isAsOf) asOfValues.push(value);
                else if (isScope) scopeValues.push(value);
                else if (isLimit) limitValues.push(value);
                else cursorValues.push(value);
              } else if (token === '--all') {
                searchAll = true;
              } else if (token.startsWith('--')) {
                // 8.6.98: an option the slash search does not know is refused instead of being folded into the query text
                // (`/loci search rollout --bogus` used to search for "--bogus rollout" and report no match).
                return { kind: 'error', text: `search: unknown option ${token}\n${SEARCH_USAGE}` };
              } else {
                queryParts.push(token);
              }
            }
            if (classValues.length > 1) return { kind: 'error', text: `search: pass --class at most once\n${SEARCH_USAGE}` };
            let searchClass;
            if (classValues.length === 1) {
              const wanted = classValues[0].trim().toLowerCase();
              if (!['episode', 'boundary', 'procedure'].includes(wanted)) {
                return { kind: 'error', text: `search: unknown class "${classValues[0]}" (expected episode, boundary or procedure)\n${SEARCH_USAGE}` };
              }
              searchClass = wanted;
            }
            const trimmedTags = rawTags.map((tag) => tag.trim());
            if (trimmedTags.some((tag) => tag.length === 0)) return { kind: 'error', text: `search: --tag needs a non-empty tag name\n${SEARCH_USAGE}` };
            const searchTags = [...new Set(trimmedTags)];
            if (asOfValues.length > 1) return { kind: 'error', text: `search: pass --as-of at most once\n${SEARCH_USAGE}` };
            let searchAsOf;
            if (asOfValues.length === 1) {
              try {
                searchAsOf = parseAsOfInstant(String(asOfValues[0]));
              } catch {
                // strict ISO 8601, same parser and rules as `dsh-loci search --as-of` / host tools / API: a bare date or
                // offset-less timestamp is UTC; impossible dates and non-ISO strings are refused, never rolled over.
                return { kind: 'error', text: `search: --as-of must be an ISO 8601 date or timestamp\n${SEARCH_USAGE}` };
              }
            }
            if (scopeValues.length > 1) return { kind: 'error', text: `search: pass --scope at most once\n${SEARCH_USAGE}` };
            let searchScope;
            if (scopeValues.length === 1) {
              const wanted = scopeValues[0].trim().toLowerCase();
              if (!['session', 'workspace', 'project', 'global'].includes(wanted)) {
                return { kind: 'error', text: `search: unknown scope "${scopeValues[0]}" (expected session, workspace, project or global)\n${SEARCH_USAGE}` };
              }
              searchScope = wanted;
            }
            if (limitValues.length > 1) return { kind: 'error', text: `search: pass --limit at most once\n${SEARCH_USAGE}` };
            let searchLimit = 10;
            let limitExplicit = false;
            if (limitValues.length === 1) {
              const rawLimit = String(limitValues[0]).trim();
              // Whole numbers only (no sign, decimal point or exponent); 1..50 like the MCP loci_search limit range.
              const limitNumber = /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN;
              if (!Number.isSafeInteger(limitNumber) || limitNumber < 1 || limitNumber > 50) {
                return { kind: 'error', text: `search: --limit must be a whole number from 1 to 50\n${SEARCH_USAGE}` };
              }
              searchLimit = limitNumber;
              limitExplicit = true;
            }
            if (searchAll && searchScope !== undefined) {
              return { kind: 'error', text: `search: pass either --all or --scope, not both\n${SEARCH_USAGE}` };
            }
            if (cursorValues.length > 1) return { kind: 'error', text: `search: pass --cursor at most once\n${SEARCH_USAGE}` };
            const searchCursor = cursorValues.length === 1 ? cursorValues[0] : undefined;
            const query = queryParts.join(' ').trim();
            if (query.length === 0) return { kind: 'error', text: SEARCH_USAGE };
            const result = await search(store, {
              query,
              // --all reads every scope in the store (the same store-wide list the CLI --all uses); --scope narrows to
              // one scope kind exactly as the MCP loci_search `scope` argument does; the default stays this project's
              // readable scopes.
              scopeKeys: searchAll ? store.allScopeKeys() : searchScope === undefined ? scopeKeys : readScopeKeys(scopes, { scope: searchScope, includeGlobal: true }),
              asOf: searchAsOf,
              ...(searchClass === undefined ? {} : { classes: [searchClass] }),
              ...(searchTags.length === 0 ? {} : { tags: searchTags }),
              statuses: ['active'],
              limit: searchLimit,
              ...(searchCursor === undefined ? {} : { cursor: searchCursor }),
              detail: 'snippet',
              channel: store.embedding,
              sessionId: session?.id,
              scopeKey: scopes.workspace,
            });
            // 8.6.112: a rejected cursor is an error, never an empty page (the same sentences the CLI prints, without
            // its `search: ` prefix -> with the same `search: ` problem line the slash surface uses everywhere).
            if (result.error === 'cursor-invalid') return { kind: 'error', text: `search: invalid cursor (pass the --cursor value printed by a previous search)\n${SEARCH_USAGE}` };
            if (result.error === 'cursor-mismatch') return { kind: 'error', text: `search: cursor does not match this query or its filters (run the search again to get a fresh cursor)\n${SEARCH_USAGE}` };
            // Name the options in effect, like the CLI human header (8.6.96). The numbers here are all post-filter
            // (total/returned/hasMore), so no total-vs-matched note is needed on this surface. A past read says so (the
            // CLI's `as of <ISO>` wording); --all is named too so a wider result set cannot be read as this project's.
            const asOfNote = searchAsOf === undefined ? '' : ` · as of ${new Date(searchAsOf).toISOString()}`;
            const allNote = searchAll ? ' · all scopes' : '';
            const scopeNote = searchScope === undefined ? '' : ` · scope ${searchScope}`;
            const filterNote = `${searchClass === undefined ? '' : ` · class ${searchClass}`}${searchTags.length === 0 ? '' : ` · tags ${searchTags.join(' + ')}`}`;
            // 8.6.102: name an explicit --limit so a truncated list is never mistaken for the default page (hasMore says more matched).
            const limitNote = limitExplicit ? ` · limit ${searchLimit}` : '';
            // 8.6.112: a continued page is named in the header (` · cursor`, after ` · limit <n>` when --limit is explicit).
            const cursorNote = searchCursor === undefined ? '' : ' · cursor';
            const lines = [`total=${result.total} returned=${result.returned} hasMore=${result.hasMore}${asOfNote}${allNote}${scopeNote}${filterNote}${limitNote}${cursorNote}`];
            for (const hit of result.hits) {
              lines.push(`${hit.id} · ${hit.class ?? 'entry'} · ${formatDate(hit.validFrom)} · ${outlineFragment(hit.title)}`);
              // 8.6.91: hits carry flags now — say when a credential-like value was redacted instead of showing it as ordinary.
              if (Array.isArray(hit.flags) && hit.flags.includes('secret-redacted')) lines.push('  note: a credential-like string was redacted before storage');
            }
            // 8.6.89: option C on the slash command too — when the gate holds entries in the scopes this search read,
            // say how many (count only, never the withheld text). The number comes from search()'s `withheld`, which
            // counts withheld entries under the structured filters (scope / class / as-of — not the query text or tags).
            // 8.6.99: with --all the store may hold other projects' held entries, so the wording says "in this store".
            // 8.6.101: with --scope the count is over the keys that scope reads (the kind itself plus the global key for
            // a non-global kind — readScopeKeys's existing rule, same as MCP loci_search scope), so the wording says
            // exactly that instead of claiming "in this project".
            if (Number(result.withheld) > 0) {
              const withheldScope = searchAll ? 'in this store' : searchScope === undefined ? 'in this project' : `in the scopes --scope ${searchScope} reads`;
              lines.push(`withheld: ${result.withheld} entr${Number(result.withheld) === 1 ? 'y' : 'ies'} ${withheldScope} withheld by the safety gate (instruction-like or index-echo) and not searchable · /loci review lists them`);
            }
            if (result.total === 0) lines.push('no match');
            // 8.6.112: when more hits exist, hand over the opaque token for the next page (same wording as CLI search
            // and MCP loci_search). Only a real page with hasMore prints it; the last page (hasMore false) does not.
            if (result.hasMore && typeof result.cursor === 'string' && result.cursor.length > 0) lines.push(`next cursor: ${result.cursor}`);
            return { kind: 'success', text: lines.join('\n') };
          }
          case 'review': {
            // 8.6.104: --all lists what was withheld or archived across every scope in the store — the same switch the
            // CLI `review --all` and `/loci search --all` use (store.allScopeKeys()). It is a bare switch (repeating it
            // is idempotent, like search's --all), not a value option; anything else is still refused before reading.
            let reviewAll = false;
            for (const token of rest) {
              if (token === '--all') reviewAll = true;
              else return unexpected('review', token);
            }
            // What the library withheld from the model, and what a person archived — the two lists this command's
            // help has always promised. The old body listed active entries twice, as "candidates" and "disputed", and
            // sent the reader to a Review tab that no longer exists; those statuses were retired with the candidate queue.
            const reviewScopeKeys = reviewAll ? store.allScopeKeys() : scopeKeys;
            const withheld = store.quarantinedEntries({ scopeKeys: reviewScopeKeys, limit: 15 });
            const archived = store.archivedEntries({ scopeKeys: reviewScopeKeys, limit: 15 });
            const lines = [`withheld (quarantined) · ${withheld.total}`, `archived · ${archived.total}`];
            // 8.6.89: name WHY each withheld entry is held (the two quarantine flags, as the CLI review does), and point
            // at both human release doors (panel two-click confirmation, or the CLI command added in 8.6.88).
            for (const item of withheld.entries) {
              const reasons = (Array.isArray(item.flags) ? item.flags : []).filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
              lines.push(`  withheld  ${item.id} · ${item.class ?? 'entry'} · ${outlineFragment(item.title)}${reasons.length > 0 ? ` · quarantine: ${reasons.join(', ')}` : ''}`);
            }
            for (const item of archived.entries) lines.push(`  archived  ${item.id} · ${item.class ?? 'entry'} · ${outlineFragment(item.title)}`);
            if (withheld.total === 0 && archived.total === 0) lines.push(`nothing withheld or archived ${reviewAll ? 'in this store' : 'in this project'}`);
            // 8.6.105: a scoped review describes this project's read set — if the store holds withheld or archived entries
            // elsewhere, say how many exist in the other scopes and point at --all (8.6.104), exactly like the CLI
            // `review` prints its "other scopes:" line. Count only, never the other scopes' ids or titles.
            if (!reviewAll) {
              const allWithheld = store.quarantinedEntries({ scopeKeys: store.allScopeKeys(), limit: 1 }).total;
              const allArchived = store.archivedEntries({ limit: 1 }).total;
              const otherWithheld = Math.max(0, allWithheld - withheld.total);
              const otherArchived = Math.max(0, allArchived - archived.total);
              if (otherWithheld > 0 || otherArchived > 0) lines.push(`other scopes: ${otherWithheld} withheld · ${otherArchived} archived (use --all to list them)`);
            }
            lines.push('');
            lines.push("withheld entries stay out of recall, search and injection: they are listed here and in the panel Archive tab, where a person can release one from quarantine (Release from quarantine), or from the command line: dsh-loci release-quarantine <id> [--reason '<text>']");
            lines.push('archived entries are kept aside: restore them from the panel (Memory → Archive) or the API');
            return { kind: 'success', text: lines.join('\n') };
          }
          case 'export': {
            if (rest.length > 0) return unexpected('export', rest[0]);
            const result = exportMarkdown(store, paths);
            return { kind: 'success', text: `wrote ${result.files} files (${result.bytes} bytes) · ${result.exportFile}` };
          }
          case 'maintenance': {
            if (rest.length > 0) return unexpected('maintenance', rest[0]);
            const result = store.maintenance();
            return { kind: 'success', text: `maintenance: ${JSON.stringify(result)}` };
          }
          case 'help':
          case '--help':
          case '-h':
            return { kind: 'success', text: HELP };
          default:
            return { kind: 'error', text: `loci: unknown command "${verb}"\n${HELP}` };
        }
      } catch (error) {
        return { kind: 'error', text: `loci: ${String(error?.message ?? error)}` };
      }
    },
  };

  // Both names run the same handler. The alias is what a person sees in the menu: a feather and the word, like a built-in row.
  const disposers = [commands.register({ ...definition, name: 'loci' })];
  // The display alias is an experiment with the registry's name rules: if a non-ASCII name is rejected, /loci must still work.
  try {
    disposers.push(commands.register({ ...definition, name: '🪶记忆' }));
  } catch (error) {
    deps.log?.info?.(`loci: display alias rejected (${String(error?.message ?? error)})`);
  }
  return () => {
    for (const dispose of disposers) dispose();
  };
}

#!/usr/bin/env node
/**
 * dsh-loci command line: the same store, without a Harness.
 *
 * Every command opens the database directly, so it works while the Harness is
 * running (WAL) and on a machine where the plugin is installed but idle.
 *
 * Usage: dsh-loci <command> [options]
 *   doctor                 health checks, exit code 1 when failing
 *   stats                  counters and budget use
 *   search <query>         print ranked hits
 *   review                 withheld (quarantined) and archived entries
 *   exempt                 sessions that never receive a memory section (--session, --allow)
 *   export                 write the Markdown projection
 *   import --dir <path> [--from auto-memory|claude] [--scope-key <key>] [--dry-run]    import Markdown entries
 *   reindex                rebuild the full-text index
 *   maintenance            run one maintenance pass
 *   migrate --target <n>   run available migrations
 *   snapshot [--label <name>]   write a consistent VACUUM INTO backup
 *   rollback --from <file> restore a snapshot (database must be idle)
 *   purge --id <id> --confirm <id>   hard-delete one entry
 *
 * Common options: --home <path> (default $DSH_HOME), --json
 */
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { effectiveConfig } from '../src/host/config.js';
import { formatDoctor, runDoctor } from '../src/host/doctor.js';
import { ensureMemoryRoot, layout, resolveDshHome, resolveMemoryRoot } from '../src/host/paths.js';
import { resolveScopes, readScopeKeys } from '../src/host/scope.js';
import { closeDatabase, openDatabase } from '../src/host/store/db.js';
import { positionOf } from '../src/host/store/axis.js';
import { exportMarkdown, importMarkdown } from '../src/host/store/export.js';
import { importPeer } from '../src/host/store/importers.js';
import { listSnapshots, migrate, newestBackup, restoreDatabaseFile } from '../src/host/store/migrate.js';
import { search, attachPathLabels, decodeCursor } from '../src/host/store/search.js';
import { Store } from '../src/host/store/store.js';
import { SCHEMA_VERSION } from '../src/host/store/schema.js';
import { buildProcedureForest, readProcedureForest, formatProcedureForest, procedureBranchContext, formatProcedureBranchLines, outlineFragment } from '../src/host/store/procedure-tree.js';
import { applyBoundaryOperation, boundaryOperationEnvelope, BOUNDARY_OPERATIONS } from '../src/host/store/boundary-algebra.js';
import { parseAsOfInstant } from '../src/host/asof.js';
import { buildVerifyPreview } from '../src/host/verify-cmd-preview.js';
import { planVerifyRun } from '../src/host/verify-cmd-policy.js';
import { buildVerifyAuditSummary, renderVerifyAuditSummary } from '../src/host/verify-cmd-audit.js';
import { executeApprovedVerifyCmd } from '../src/host/verify-cmd-run.js';
import { appendVerifyAuditRecord, AUDIT_LOG_FILENAME, readVerifyAuditLog } from '../src/host/verify-cmd-audit-log.js';
import { formatDate } from '../src/host/inject/index-section.js';
import { createSemanticDetector, verifySemanticAssets } from '../src/host/semantic-detector.js';
import { createSemanticSearcher, reciprocalRankFusion, SEMANTIC_SEARCH_DEFAULTS } from '../src/host/semantic-search.js';

// 8.6.168 (round 217): every human-readable CLI line that prints a stored title (or the boundary view's constraint and
// exceptions) is a single-line label. A stored title goes through cleanText at write time, which turns C0/C1 controls
// into spaces but keeps newlines and tabs; printed raw into show, search hits, review lists, journal tables,
// archive/restore/release-quarantine confirmations and boundary-op's boundary view, a newline in a title split the line
// and could forge a following label line. titleLine folds it with the same outlineFragment used by the procedure-tree
// outline/branch lines (8.6.165-8.6.166) and by show's metadata labels (8.6.167): strip ANSI CSI, cleanText, collapse
// whitespace to one line, trim. --json and every machine-readable output still carry the raw stored title.
const titleLine = (value) => outlineFragment(value);

// One source of truth for the version: the manifest that actually ships.
const PLUGIN_VERSION = JSON.parse(
  readFileSync(new URL('../package.json', import.meta.url), 'utf8'),
).version;

/** The shipped manifest, read once: version for reports, engines for the host check. */
const MANIFEST = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));

const rawArgv = process.argv.slice(2);

/**
 * Find the subcommand wherever it sits.
 *
 * `--json doctor` used to print the help text and exit 2 because the first token
 * was taken as the command. Flags are position-independent now, which is what
 * everyone expects from a CLI.
 */
const COMMANDS = new Set([
  'doctor',
  'journal',
  'stats',
  'procedure-tree',
  'boundary-op',
  'archive',
  'restore',
  'release-quarantine',
  'verify-preview',
  'verify-run',
  'verify-audit',
  'semantic-detect',
  'semantic-verify-assets',
  'semantic-search',
  'search',
  'show',
  'review',
  'exempt',
  'export',
  'import',
  'reindex',
  'maintenance',
  'migrate',
  'rollback',
  'purge',
  'verify',
  'snapshot',
  'snapshots',
  'help',
]);
// Flags whose following token is a value, never the subcommand name. The command scan skips those values, so a
// directory or label that happens to be named like a command (`--home archive archive <id>`) still selects the real
// command. Only the command token itself is dropped from argv, so a flag value equal to the command name
// (`--reason archive`, `--home restore`) survives for the flag readers instead of being swallowed (8.6.32).
const VALUE_FLAGS = new Set([
  'approve', 'as-of', 'cache', 'class', 'confirm', 'dir', 'from', 'home', 'id', 'input', 'input-file', 'label', 'last', 'limit',
  'mode', 'model-root', 'query', 'reason', 'rev', 'runtime-dir', 'scope', 'scope-key', 'scope-label', 'session', 'stage-root',
  'status', 'tag', 'target', 'text', 'text-file', 'weights-dir',
]);
let commandIndex = -1;
for (let index = 0; index < rawArgv.length; index += 1) {
  const token = rawArgv[index];
  const previous = index > 0 ? rawArgv[index - 1] : undefined;
  if (COMMANDS.has(token) && !(typeof previous === 'string' && VALUE_FLAGS.has(previous.replace(/^--/, '')))) {
    commandIndex = index;
    break;
  }
}
const command = commandIndex >= 0 ? rawArgv[commandIndex] : 'help';
// Keep the original token order for the flag readers below, dropping only the command token itself.
const argv = [command, ...rawArgv.filter((_, index) => index !== commandIndex)];

// `dsh-loci --version` is the first thing anyone types. It used to fall through
// to the help text, which looks like the version flag is unsupported rather than
// like the value was never wired up.
if (rawArgv.some((token) => token === '--version' || token === '-v' || token === 'version')) {
  console.log(PLUGIN_VERSION);
  process.exit(0);
}
const flag = (name) => {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith('--') ? '' : value;
};
const has = (name) => argv.includes(`--${name}`);
const json = has('json');
const home = resolveDshHome(flag('home'));
const memoryRoot = resolveMemoryRoot(home);
const paths = layout(memoryRoot);

/** Print a value as JSON or human text. */
function emit(value, text) {
  if (json) console.log(JSON.stringify(value, null, 2));
  else console.log(text);
}

/** Open the store for a command that needs it, and close it after the work settles. */
async function withStore(fn, options = {}) {
  // Read-only diagnostics on a fresh home: there is no database to open, and asking must not create or migrate one.
  // `runDoctor` understands `store: null` and reports "fresh home — nothing to check" instead of throwing ENOENT.
  if (options.readOnly === true && !existsSync(paths.db)) return fn(null);
  // 8.6.182: diagnostics that only read on a fresh home should answer empties without creating memory.db, while an
  // existing store keeps its previous open mode (a read-only SQLite open of a WAL database leaves -wal/-shm files and
  // would make `rollback` refuse). Check blocked paths first, without creating any missing directories.
  if (options.nullWhenMissing === true && !existsSync(paths.db)) {
    const root = resolve(memoryRoot);
    for (const dir of [root, join(root, 'backups'), join(root, 'exports'), join(root, 'markdown')]) {
      if (existsSync(dir) && !statSync(dir).isDirectory()) throw new Error(`not a directory: ${dir}`);
    }
    return fn(null);
  }
  ensureMemoryRoot(memoryRoot);
  // Read-only unless the caller is actually changing something.
  //
  // `new Store()` migrates in its constructor, so every read-only command (`doctor`, `stats`, `search`, `export`, the
  // readiness check) used to upgrade the live database just by being asked a question. That is how the production store
  // reached v13 during development without anyone deciding to migrate it — two backup files were the only evidence.
  const store = new Store({
    memoryRoot,
    paths,
    config: effectiveConfig({ home }),
    pluginVersion: PLUGIN_VERSION,
    readOnly: options.readOnly === true,
  });
  try {
    return await fn(store);
  } finally {
    store.close();
  }
}

const sessionsScope = () => {
  const scopes = resolveScopes({ sessionId: 'cli', cwd: process.cwd() });
  return { scopes, scopeKeys: readScopeKeys(scopes, { includeGlobal: true }) };
};

/**
 * The scope set a diagnostic command should look at.
 *
 * `stats` and `doctor` answer "what is in my store", so they default to the whole
 * database; narrowing happens only when the caller passes `--scope` or asks for a
 * session view. Reporting zero entries because the shell's cwd happened to be a
 * different directory is a diagnostic that lies.
 */
const diagnosticScope = () => {
  if (has('session')) {
    const { scopeKeys } = sessionsScope();
    return { scopeKeys };
  }
  const kind = flag('scope');
  if (kind !== undefined && kind !== '') return { scopeKeys: [], kind };
  return { scopeKeys: undefined };
};

// 8.6.106: argument hygiene for the simple commands (the CLI counterpart of the 8.6.103 slash guard).
//
// `dsh-loci stats --bogus`, `doctor --fix`, `review --json=1`, `export --bogus`, `maintenance --dry-run` used to ignore
// the word and do the work anyway — an export that the caller meant to change wrote its Markdown projection, a
// maintenance run started, and a mistyped `--home` sent the command at the default home. Each of these five commands
// now accepts only the options listed here (global `--json` and `--home <dir>`; `--all` for review; `--session` and
// `--scope <kind>` for stats) and refuses anything else BEFORE opening the store or doing any work:
//   <command>: unexpected argument <token>
//   usage: dsh-loci <command> ...
// A value option with no value (`--home` at the end or followed by another `--flag`) is refused too. `--version` and
// `-v` are handled above for the whole CLI and are not reached here. The other CLI commands keep their own parsers.
const SIMPLE_COMMAND_OPTIONS = {
  stats: { switches: ['json', 'session'], values: ['home', 'scope'], usage: 'usage: dsh-loci stats [--json] [--session] [--scope <kind>] [--home <dir>]' },
  doctor: { switches: ['json'], values: ['home'], usage: 'usage: dsh-loci doctor [--json] [--home <dir>]' },
  review: { switches: ['json', 'all'], values: ['home'], usage: 'usage: dsh-loci review [--all] [--json] [--home <dir>]' },
  export: { switches: ['json'], values: ['home'], usage: 'usage: dsh-loci export [--json] [--home <dir>]' },
  maintenance: { switches: ['json'], values: ['home'], usage: 'usage: dsh-loci maintenance [--json] [--home <dir>]' },
};
function simpleCommandProblem(name) {
  const spec = SIMPLE_COMMAND_OPTIONS[name];
  if (spec === undefined) return undefined;
  const tokens = argv.slice(1);
  const problem = (message) => `${name}: ${message}\n${spec.usage}`;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.startsWith('--')) {
      const option = token.slice(2);
      if (spec.switches.includes(option)) continue;
      if (spec.values.includes(option)) {
        const value = tokens[index + 1];
        if (value === undefined || value.startsWith('--')) return problem(`option --${option} needs a value`);
        index += 1;
        continue;
      }
      return problem(`unexpected argument ${token}`);
    }
    return problem(`unexpected argument ${token}`);
  }
  return undefined;
}

// 8.6.108: the same hygiene for the operator / mutating commands (the human-door commands a person types by hand).
//
// These commands used to ignore flags they did not know, so a typo could do something other than what was asked:
// `exempt --session s --alow` exempted the session from injection instead of lifting the exemption; `verify --id x
// --unpn` pinned instead of unpinning; `rollback --frm file` restored the newest snapshot instead of the named one;
// `archive m_… --dry-run` archived for real; `import --dir d --dryrun` imported instead of a dry run. Each command now
// accepts only the options it reads and at most the positional arguments it takes; anything else is refused BEFORE
// the store is opened or any work is done:
//   <command>: unexpected argument <token>
//   <command>: option --<name> needs a value
// followed by that command's usage line, exit code 2, nothing on stdout. `archive` / `restore` /
// `release-quarantine` take exactly one <id>: zero ids print the usage line alone (the historical output), a second
// positional word is refused by name. `verify --status …` keeps its own explicit refusal (see the verify case).
const OPERATOR_COMMAND_OPTIONS = {
  archive: {
    switches: ['json'], values: ['home', 'reason'], minPositionals: 1, maxPositionals: 1,
    usage: "usage: dsh-loci archive <id> [--reason '<text>'] [--json]",
  },
  restore: {
    switches: ['json'], values: ['home', 'reason'], minPositionals: 1, maxPositionals: 1,
    usage: "usage: dsh-loci restore <id> [--reason '<text>'] [--json]",
  },
  'release-quarantine': {
    switches: ['json'], values: ['home', 'reason'], minPositionals: 1, maxPositionals: 1,
    usage: "usage: dsh-loci release-quarantine <id> [--reason '<text>'] [--json]",
  },
  exempt: {
    switches: ['json', 'allow'], values: ['home', 'session', 'reason'], maxPositionals: 0,
    usage: 'usage: dsh-loci exempt [--session <id>] [--allow] [--reason <text>] [--json] [--home <dir>]',
  },
  verify: {
    switches: ['json', 'unpin'], values: ['home', 'id'], maxPositionals: 0,
    usage: 'usage: dsh-loci verify --id <id> [--unpin] [--json] [--home <dir>]',
  },
  import: {
    switches: ['json', 'dry-run'], values: ['home', 'dir', 'from', 'scope-key', 'scope-label'], maxPositionals: 0,
    usage: 'usage: dsh-loci import --dir <path> [--from auto-memory|claude] [--scope-key <key>] [--scope-label <label>] [--dry-run] [--json] [--home <dir>]',
  },
  reindex: { switches: ['json'], values: ['home'], maxPositionals: 0, usage: 'usage: dsh-loci reindex [--json] [--home <dir>]' },
  snapshots: { switches: ['json'], values: ['home'], maxPositionals: 0, usage: 'usage: dsh-loci snapshots [--json] [--home <dir>]' },
  snapshot: { switches: ['json'], values: ['home', 'label'], maxPositionals: 0, usage: 'usage: dsh-loci snapshot [--label <name>] [--json] [--home <dir>]' },
  migrate: { switches: ['json'], values: ['home', 'target'], maxPositionals: 0, usage: 'usage: dsh-loci migrate [--target <n>] [--json] [--home <dir>]' },
  rollback: { switches: ['json'], values: ['home', 'from'], maxPositionals: 0, usage: 'usage: dsh-loci rollback [--from <snapshot>] [--json] [--home <dir>]' },
  purge: {
    switches: ['json', 'allow-hard-delete'], values: ['home', 'id', 'confirm'], maxPositionals: 0,
    usage: 'usage: dsh-loci purge --id <id> --confirm <id> [--allow-hard-delete] [--json] [--home <dir>]',
  },
  // 8.6.114: the remaining read-only / lab commands (argument hygiene part 4; verify-run stays deliberately untouched
  // because it is verifyCmd's policy-check entry and the only way its whitelist is ever reached). Each of these used
  // to ignore unknown flags: `verify-audit --lst 5` silently showed 10 records, `semantic-detect --full-verfy` silently
  // fell back to weights-only verification, `semantic-search --mode=semantic` silently ran hybrid, and
  // `semantic-verify-assets --heavy=1` silently skipped the heavy hash pass. Now they accept only what they read.
  'verify-audit': {
    switches: ['json'], values: ['home', 'last'], maxPositionals: 0,
    usage: 'usage: dsh-loci verify-audit [--last N] [--json] [--home <dir>]',
  },
  'verify-preview': {
    switches: ['json'], values: ['home'], maxPositionals: 0,
    usage: 'usage: dsh-loci verify-preview [--json] [--home <dir>]',
  },
  'semantic-verify-assets': {
    switches: ['json', 'heavy'], values: ['home', 'runtime-dir', 'model-root', 'weights-dir'], maxPositionals: 0,
    usage: 'usage: dsh-loci semantic-verify-assets --model-root <dir> --runtime-dir <dir> [--weights-dir <dir>] [--heavy] [--json] [--home <dir>]',
  },
  'semantic-detect': {
    switches: ['json', 'full-verify', 'no-verify'], values: ['home', 'runtime-dir', 'model-root', 'weights-dir', 'text', 'text-file'], maxPositionals: 0,
    usage: 'usage: dsh-loci semantic-detect --text "<text>" | --text-file <path> [--model-root <dir>] [--runtime-dir <dir>] [--weights-dir <dir>] [--full-verify | --no-verify] [--json] [--home <dir>]',
  },
  'semantic-search': {
    switches: ['json', 'all', 'full-verify', 'no-verify'], values: ['home', 'query', 'mode', 'limit', 'runtime-dir', 'model-root', 'weights-dir', 'cache'], maxPositionals: Infinity,
    usage: 'usage: dsh-loci semantic-search --query "<text>" [--mode hybrid|semantic] [--limit N] [--all] [--cache <file>] [--full-verify | --no-verify] [--json] [--home <dir>] [--runtime-dir <dir>] [--model-root <dir>] [--weights-dir <dir>]',
  },
};
function operatorCommandProblem(name) {
  const spec = OPERATOR_COMMAND_OPTIONS[name];
  if (spec === undefined) return undefined;
  const tokens = argv.slice(1);
  const problem = (message) => `${name}: ${message}\n${spec.usage}`;
  const positionals = [];
  // A value option given twice used to silently keep the first value (`verify --id a --id b` pinned a; `--reason` /
  // `--label` / `--session` dropped the second value). Each value option is accepted once; `--json`, `--allow`,
  // `--unpin`, `--dry-run`, `--allow-hard-delete` are switches and repeating them is harmless.
  const seenValueOptions = new Set();
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.startsWith('--')) {
      const option = token.slice(2);
      if (spec.switches.includes(option)) continue;
      if (spec.values.includes(option)) {
        const value = tokens[index + 1];
        if (value === undefined || value.startsWith('--')) return problem(`option --${option} needs a value`);
        if (seenValueOptions.has(option)) return problem(`option --${option} given more than once`);
        seenValueOptions.add(option);
        index += 1;
        continue;
      }
      return problem(`unexpected argument ${token}`);
    }
    positionals.push(token);
  }
  if (spec.minPositionals !== undefined && positionals.length < spec.minPositionals) return spec.usage;
  const maxPositionals = spec.maxPositionals ?? 0;
  if (positionals.length > maxPositionals) return problem(`unexpected argument ${positionals[maxPositionals]}`);
  return undefined;
}

// 8.6.114: the human view `journal` keeps its own tiny parser (`--days=<n>` is an equals-form option only). It reads
// --days=<n> (malformed values keep their historical fallback to 7 days, e.g. --days=abc), --json and --home <dir>;
// every other token used to be ignored (`journal --day=30` showed 7 days, `journal --extra` was accepted silently).
// Refused before the store opens: journal: unexpected argument <token> / option --home needs a value / option --home
// given more than once / option --days takes the form --days=<n> / option --days=<n> given more than once, + usage.
const JOURNAL_USAGE = 'usage: dsh-loci journal [--days=N] [--json] [--home <dir>]';
function journalCommandProblem() {
  const tokens = argv.slice(1);
  const problem = (message) => `journal: ${message}\n${JOURNAL_USAGE}`;
  let homeSeen = false;
  let daysSeen = false;
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === '--json') continue;
    if (token.startsWith('--days=')) {
      if (daysSeen) return problem('option --days=<n> given more than once');
      daysSeen = true;
      continue;
    }
    if (token === '--days') return problem('option --days takes the form --days=<n>');
    if (token.startsWith('--')) {
      if (token !== '--home') return problem(`unexpected argument ${token}`);
      const value = tokens[index + 1];
      if (value === undefined || value.startsWith('--')) return problem('option --home needs a value');
      if (homeSeen) return problem('option --home given more than once');
      homeSeen = true;
      index += 1;
      continue;
    }
    return problem(`unexpected argument ${token}`);
  }
  return undefined;
}

try {
  switch (command) {
  case 'doctor': {
    const problem = simpleCommandProblem('doctor');
    if (problem !== undefined) {
      console.error(problem);
      process.exitCode = 2;
      break;
    }
    const result = await withStore(
        (store) => runDoctor({ store, paths, config: effectiveConfig({ home }), engines: MANIFEST.engines }),
        { readOnly: true },
      );
    if (result === undefined) {
      // The usage error above already explained itself; do not print an empty answer on top of it.
    } else if (json) console.log(JSON.stringify(result, null, 2));
    else console.log(formatDoctor(result));
    process.exitCode = result.status === 'fail' ? 1 : 0;
    break;
  }
  case 'stats': {
    const problem = simpleCommandProblem('stats');
    if (problem !== undefined) {
      console.error(problem);
      process.exitCode = 2;
      break;
    }
    // 8.6.182: a fresh home has no database; stats is a read-only question and must answer zeroes without creating it.
    const result = await withStore((store) => {
      const { scopeKeys } = diagnosticScope();
      if (store === null) {
        const mode = effectiveConfig({ home }).vectorMode ?? 'off';
        return {
          schemaVersion: SCHEMA_VERSION,
          indexRev: 1,
          revisions: 0,
          heads: 0,
          byStatus: {},
          byKind: {},
          byScope: {},
          hostVersion: null,
          withheld: 0,
          lastInjection: null,
          dbBytes: 0,
          vector: { mode, healthy: false, lastError: null, lastCheckedAt: null, configured: false, calls: 0, vectors: 0, parkedUntil: null },
          memoryRoot,
          injections: [],
        };
      }
      return { ...store.stats({ scopeKeys }), injections: store.recentInjections(10) };
    }, { nullWhenMissing: true });
    if (json) console.log(JSON.stringify(result, null, 2));
    else {
      const statuses = Object.entries(result.byStatus).map(([key, count]) => `${key}=${count}`).join(' ') || 'empty';
      // The counts are by class (episode / boundary / procedure). The response key is still `byKind` for compatibility
      // with existing consumers; the label a person reads must name what the numbers are (8.6.13).
      const classes = Object.entries(result.byKind).map(([key, count]) => `${key}=${count}`).join(' ') || 'empty';
      console.log(`store       ${result.memoryRoot}`);
      console.log(`schema      v${result.schemaVersion} · index rev ${result.indexRev}`);
      console.log(`rows        ${result.revisions} revisions · ${result.heads} entries · ${result.dbBytes} bytes`);
      console.log(`status      ${statuses}`);
      console.log(`class       ${classes}`);
      // 8.6.89: the gate holds instruction-like AND index-echo entries, out of recall, search and injection.
      console.log(`withheld    ${result.withheld} instruction-like or index-echo (kept out of recall, search and injection)`);
      console.log(
        `injection   ${result.lastInjection === null ? 'none yet' : `${result.lastInjection.bytes} bytes (${result.lastInjection.listed} listed, ${result.lastInjection.hidden} hidden)`}`,
      );
    }
    break;
  }
  case 'procedure-tree': {
    // 8.6.113: the read-only procedure forest takes no positional words and only --json / --home; before this every
    // other token was ignored (a typo silently listed the whole forest). Refused before the store is opened.
    const ptUsageText = 'usage: dsh-loci procedure-tree [--json] [--home <dir>]';
    const ptProblem = (message) => {
      console.error(`procedure-tree: ${message}`);
      console.error(ptUsageText);
      process.exitCode = 2;
    };
    let ptBad = false;
    let ptHomeSeen = false;
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--json') continue;
      if (token === '--home') {
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          ptProblem('option --home needs a value');
          ptBad = true;
          break;
        }
        if (ptHomeSeen) {
          ptProblem('option --home given more than once');
          ptBad = true;
          break;
        }
        ptHomeSeen = true;
        i += 1;
        continue;
      }
      ptProblem(`unexpected argument ${token}`);
      ptBad = true;
      break;
    }
    if (ptBad) break;
    // 8.6.181: readOnly withStore hands back null when memory.db does not exist yet (it must not create one). A fresh
    // home has no procedures; describe that empty forest instead of dereferencing null.
    const forest = await withStore(
      (store) => (store === null ? buildProcedureForest([]) : readProcedureForest(store.db, { now: typeof store.now === 'function' ? store.now() : Date.now() })),
      { readOnly: true },
    );
    emit(forest, formatProcedureForest(forest));
    break;
  }
  case 'boundary-op': {
    // Explicit caller-driven boundary algebra (v0, 2026-12-20; tool-layer CLI entry added 2026-12-22 round 70). The
    // payload is the same object POST /api/loci/boundary-op accepts: content (titles, constraints, exceptions, patches)
    // always comes from the caller; the module only records the structural move and provenance. Every operation needs a
    // non-empty reason; `--reason` is a convenience override for the payload's reason field.
    // 8.6.113: argument hygiene for this MUTATING command (the operator commands learned it in 8.6.108; boundary-op did
    // not). It used to skip any unknown `--flag` (`boundary-op relax --input … --dry-run` applied the move for real),
    // drop a second `--input` / `--reason` silently, and consume the next flag as a value (`--input --json` became a JSON
    // parse error). Now it accepts exactly: one operation word, --input <json|-> / --input-file <path> (at most once),
    // --reason <text> (at most once), --home <dir> (at most once, global) and the repeatable --json switch. Anything
    // else is refused BEFORE the store is opened or any payload is read:
    //   boundary-op: unexpected argument <token>
    //   boundary-op: option --<name> needs a value
    //   boundary-op: option --<name> given more than once
    // followed by the usage line, exit 2, nothing on stdout. Zero operation words still print the usage line alone; an
    // unknown operation word keeps the historical `unknown boundary operation: <op>` line after the usage line.
    const usageText = `usage: dsh-loci boundary-op <${BOUNDARY_OPERATIONS.join('|')}> --input '<json>' | --input-file <path> | --input - [--reason '<text>'] [--json]`;
    const usage = () => console.error(usageText);
    const boundaryProblem = (message) => {
      console.error(`boundary-op: ${message}`);
      console.error(usageText);
      process.exitCode = 2;
    };
    const boundaryValueFlags = ['home', 'input', 'input-file', 'reason'];
    const boundarySeenValues = new Set();
    const boundaryPositionals = [];
    let boundaryBad = false;
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--json') continue;
      if (token.startsWith('--')) {
        const name = token.slice(2);
        if (!boundaryValueFlags.includes(name)) {
          boundaryProblem(`unexpected argument ${token}`);
          boundaryBad = true;
          break;
        }
        const value = argv[i + 1];
        if (value === undefined || value.startsWith('--')) {
          boundaryProblem(`option --${name} needs a value`);
          boundaryBad = true;
          break;
        }
        if (boundarySeenValues.has(name)) {
          boundaryProblem(`option --${name} given more than once`);
          boundaryBad = true;
          break;
        }
        boundarySeenValues.add(name);
        i += 1;
        continue;
      }
      boundaryPositionals.push(token);
    }
    if (boundaryBad) break;
    if (boundaryPositionals.length === 0) {
      usage();
      process.exitCode = 2;
      break;
    }
    const op = boundaryPositionals[0];
    if (!BOUNDARY_OPERATIONS.includes(op)) {
      usage();
      console.error(`unknown boundary operation: ${op}`);
      process.exitCode = 2;
      break;
    }
    if (boundaryPositionals.length > 1) {
      boundaryProblem(`unexpected argument ${boundaryPositionals[1]}`);
      break;
    }
    const inputFlag = argv.includes('--input') ? flag('input') : undefined;
    const inputFile = flag('input-file');
    const reasonFlag = flag('reason');
    let raw;
    try {
      if (inputFile !== undefined && inputFile !== '') raw = readFileSync(inputFile, 'utf8');
      else if (inputFlag === '-') raw = readFileSync(0, 'utf8');
      else if (inputFlag !== undefined && inputFlag !== '') raw = inputFlag;
    } catch (error) {
      console.error('boundary-op: cannot read input: ' + String(error?.message ?? error));
      process.exitCode = 2;
      break;
    }
    if (raw === undefined) {
      usage();
      process.exitCode = 2;
      break;
    }
    let payload;
    try {
      // Windows PowerShell 5.1 writes a UTF-8 BOM by default (Set-Content / Out-File -Encoding UTF8); a payload file
      // produced that way is still a valid JSON object, so strip one leading BOM before parsing (8.6.32).
      payload = JSON.parse(String(raw).replace(/^\uFEFF/, ''));
    } catch (error) {
      console.error('boundary-op: invalid JSON input: ' + String(error?.message ?? error));
      process.exitCode = 2;
      break;
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      console.error('boundary-op: input must be a JSON object with the operation fields (for example {"id":"m_...","reason":"..."})');
      process.exitCode = 2;
      break;
    }
    if (reasonFlag !== undefined && reasonFlag !== '') payload = { ...payload, reason: reasonFlag };
    try {
      const result = await withStore((store) => applyBoundaryOperation(store, op, payload));
      // One public envelope shared with POST /api/loci/boundary-op (8.6.31): merge sources are superseded, not
      // archived; synthesize reports its new id under `created` like split; entry/entries are boundaryView shapes.
      const out = boundaryOperationEnvelope(result);
      const views = Array.isArray(out.entries) ? out.entries : out.entry ? [out.entry] : [];
      if (json) console.log(JSON.stringify(out, null, 2));
      else {
        const parts = [`boundary-op ${out.op}`, `${out.id ?? '(none)'}`];
        if (out.op === 'merge') parts.push(`superseded ${out.superseded && out.superseded.length > 0 ? out.superseded.join(', ') : 'none'}`);
        else parts.push(`archived ${out.archived.length > 0 ? out.archived.join(', ') : 'none'}`);
        if (out.created) parts.push(`created ${out.created.join(', ')}`);
        console.log(parts.join(' · '));
        for (const view of views) {
          console.log(`  ${view.id}@${view.revision} · strength ${view.strength}${view.archived ? ' · archived' : ''}`);
          console.log(`    title: ${titleLine(view.title)}`);
          console.log(`    constraint: ${titleLine(view.constraint ?? '(none)')}`);
          if (view.exceptions.length > 0) console.log(`    exceptions: ${titleLine(view.exceptions.join('; '))}`);
          if (Object.keys(view.lineage).length > 0) console.log(`    lineage: ${JSON.stringify(view.lineage).slice(0, 300)}`);
          // 8.6.209 (round 262): an operation can write text the sanitizer flags instruction-like / index-echo (the
          // revision is then withheld from recall/search/injection until a person releases it, and boundary algebra
          // refuses further moves on it since 8.6.207). Name the stored flags and the quarantine state here, as the
          // operator `show` view already does, so the human output never hides that the result was withheld.
          const viewFlags = Array.isArray(view.flags) ? view.flags : [];
          if (viewFlags.length > 0) console.log(`    flags: ${titleLine(viewFlags.join(', '))}`);
          const heldFlags = viewFlags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
          if (heldFlags.length > 0) {
            console.log(`    withheld (${heldFlags.join(', ')}) — kept out of recall, search and injection until a person releases it`);
          }
        }
      }
    } catch (error) {
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), op }, null, 2));
      else console.error('boundary-op failed: ' + String(error?.message ?? error));
      process.exitCode = 1;
    }
    break;
  }
  case 'archive':
  case 'restore': {
    // Reversible set-aside / bring-back for any entry class (the CLI counterpart of the panel's Archive / Restore).
    // Archiving keeps the original archived_at when repeated; restoring records the closed absence interval through
    // Store.archive (schema v23), so as-of reads still know the entry was unavailable during that window. Neither
    // operation writes a revision; both are audited by the store with actor 'cli'.
    const action = command;
    const operatorProblem = operatorCommandProblem(action);
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const id = argv.slice(1).find((token, index, rest) => !token.startsWith('--') && !['--home', '--reason'].includes(rest[index - 1]));
    const usage = () => console.error(`usage: dsh-loci ${action} <id> [--reason '<text>'] [--json]`);
    if (id === undefined || id === '') {
      usage();
      process.exitCode = 2;
      break;
    }
    const reasonFlag = flag('reason');
    const reason = typeof reasonFlag === 'string' && reasonFlag.trim().length > 0 ? reasonFlag.trim().slice(0, 400) : undefined;
    try {
      const result = await withStore((store) => {
        const before = store.get(id).entry;
        const wasArchived = before.archivedAt !== null && before.archivedAt !== undefined;
        if (action === 'restore' && !wasArchived) throw new Error(`${id} is not archived`);
        const entry = store.archive(id, action === 'archive', { actor: 'cli', ...(reason !== undefined ? { reason } : {}) });
        const nowArchived = entry.archivedAt !== null && entry.archivedAt !== undefined;
        return {
          action,
          id: entry.id,
          changed: action === 'archive' ? !wasArchived : wasArchived,
          entry: { id: entry.id, class: entry.class ?? null, title: entry.title ?? '', revision: entry.revision ?? null, status: entry.status ?? null, archived: nowArchived, archivedAt: entry.archivedAt ?? null },
        };
      });
      if (json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`${result.action} · ${result.entry.id} · ${result.entry.class ?? 'entry'} · ${titleLine(result.entry.title)}`);
        console.log(`  revision ${result.entry.revision} · archived_at ${result.entry.archivedAt ?? 'none'} · changed ${result.changed ? 'yes' : 'no'}`);
      }
    } catch (error) {
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), action }, null, 2));
      else console.error(`${action} failed: ` + String(error?.message ?? error));
      process.exitCode = 1;
    }
    break;
  }
  case 'release-quarantine': {
    // A person's decision, from the terminal: lift the quarantine gate for one reviewed entry (the CLI counterpart of
    // the panel's Archive → Release from quarantine and POST /api/loci/release-quarantine). Store.releaseQuarantine
    // removes only the instruction-like / index-echo flags of the current revision, keeps every other flag, writes an
    // audit line with actor 'cli' and never bumps a revision; a later edit re-runs the sanitiser. Repeated release or
    // a clean entry changes nothing and records nothing. There is deliberately no model-facing tool for this: like
    // archive/restore it is a human-typed door.
    const action = 'release-quarantine';
    const operatorProblem = operatorCommandProblem(action);
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const id = argv.slice(1).find((token, index, rest) => !token.startsWith('--') && !['--home', '--reason'].includes(rest[index - 1]));
    const usage = () => console.error("usage: dsh-loci release-quarantine <id> [--reason '<text>'] [--json]");
    if (id === undefined || id === '') {
      usage();
      process.exitCode = 2;
      break;
    }
    const reasonFlag = flag('reason');
    const reason = typeof reasonFlag === 'string' && reasonFlag.trim().length > 0 ? reasonFlag.trim().slice(0, 400) : undefined;
    try {
      const result = await withStore((store) => {
        const before = store.get(id).entry;
        const held = (before.flags ?? []).filter((f) => f === 'instruction-like' || f === 'index-echo');
        const entry = store.releaseQuarantine(id, { actor: 'cli', ...(reason !== undefined ? { reason } : {}) });
        const flags = Array.isArray(entry.flags) ? entry.flags : [];
        return {
          action,
          id: entry.id,
          changed: held.length > 0,
          entry: { id: entry.id, class: entry.class ?? null, title: entry.title ?? '', revision: entry.revision ?? null, status: entry.status ?? null, flags },
        };
      });
      if (json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`${result.action} · ${result.entry.id} · ${result.entry.class ?? 'entry'} · ${titleLine(result.entry.title)}`);
        console.log(`  revision ${result.entry.revision} · flags now: ${result.entry.flags.length > 0 ? result.entry.flags.join(', ') : 'none'} · changed ${result.changed ? 'yes' : 'no'}`);
        if (!result.changed) console.log('  note: this entry was not withheld; nothing changed and no audit line was written');
      }
    } catch (error) {
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), action }, null, 2));
      else console.error(`${action} failed: ` + String(error?.message ?? error));
      process.exitCode = 1;
    }
    break;
  }
  case 'verify-run': {
    // Policy check only — NEVER executes a verifyCmd. Default allowlist is empty, so every real procedure is blocked.
    const id = flag('id');
    const approve = flag('approve');
    if (!id) {
      console.error('verify-run needs --id <memory id> [--approve <token>]');
      process.exitCode = 2;
      break;
    }
    // Read-only store access; the procedure row is fetched first, then the isolated executor (which itself enforces
    // allowlist + per-command token + approved-test-host gate) decides whether anything may run.
    const loaded = await withStore(
      (store) => {
        if (!store) return null;
        try {
          const row = store.get(id).entry;
          // 8.6.195: an archived (or deleted) procedure is set aside and not runnable even if its id is allowlisted.
          if (!row || row.class !== 'procedure' || row.status !== 'active' || (row.archivedAt !== null && row.archivedAt !== undefined) || (row.deletedAt !== null && row.deletedAt !== undefined)) return null;
          // 8.6.206 (round 259): carry the quarantine flags to the policy — a withheld procedure is not runnable
          // until a person releases the gate (the policy refuses it as blocked_by_policy before any host check).
          // 8.6.237 (round 292): carry the event-time interval and the Store clock so the policy can refuse an expired
          // or not-yet-valid procedure as blocked_by_policy (verify-preview already omits it from the current list).
          return {
            id: row.id,
            title: row.title,
            verifyCmd: row.verifyCmd,
            flags: Array.isArray(row.flags) ? row.flags : [],
            validFrom: typeof row.validFrom === 'number' ? row.validFrom : null,
            validTo: typeof row.validTo === 'number' ? row.validTo : null,
            clockNow: typeof store.now === 'function' ? store.now() : Date.now(),
          };
        } catch {
          return null;
        }
      },
      { readOnly: true },
    );
    if (!loaded) {
      const blocked = { status: 'blocked_by_policy', id, executed: false, reason: 'not an active procedure' };
      emit(blocked, `verify-run policy check (NOTHING EXECUTED): blocked_by_policy — not an active procedure`);
      break;
    }
    const result = executeApprovedVerifyCmd({
      procedure: loaded,
      approvedToken: approve ?? undefined,
      // Only used when the policy declares staged packages for this id (#41 → read-only semver); never a general package path.
      stageRoot: flag('stage-root') || undefined,
      now: loaded.clockNow,
    });
    // Opt-in persistence (RFC §8.2 item 5): only an ACTUALLY EXECUTED run is appended, as one redacted JSONL line under
    // the selected DSH home's memory root. Blocked/not-run results never create or touch the audit log.
    if (result.executed === true && has('save-audit')) {
      try {
        const saved = appendVerifyAuditRecord(join(memoryRoot, AUDIT_LOG_FILENAME), result.audit);
        result.auditSaved = saved.path;
        result.auditRecordedAt = saved.recordedAt;
      } catch (error) {
        result.auditSaveError = String(error?.message ?? error);
      }
    }
    emit(
      result,
      result.executed
        ? `verify-run: RAN in isolation on approved test host ${result.host} (exit status is an observation only — NOT a pass/fail verdict)\n${renderVerifyAuditSummary(result.audit)}` +
            (result.auditSaved ? `\naudit saved: ${result.auditSaved} @ ${result.auditRecordedAt}` : result.auditSaveError ? `\naudit NOT saved: ${result.auditSaveError}` : '')
        : `verify-run policy check (NOTHING EXECUTED): ${result.status} — ${result.reason}${result.token ? `\napproval token: ${result.token}` : ''}` +
            (result.audit ? `\n${renderVerifyAuditSummary(result.audit)}` : ''),
    );
    break;
  }
  case 'verify-audit': {
    // Read-only view of the opt-in verifyCmd audit log. Default: last 10 records; --last N changes the window.
    // 8.6.114: only --last N / --json / --home <dir> are read; anything else is refused before the audit log or store
    // is touched. An explicit --last must now be a positive whole number (a typo used to fall back to 10 silently).
    const vaUsage = OPERATOR_COMMAND_OPTIONS['verify-audit'].usage;
    const vaProblem = operatorCommandProblem('verify-audit');
    if (vaProblem !== undefined) {
      console.error(vaProblem);
      process.exitCode = 2;
      break;
    }
    const rawLast = flag('last');
    if (rawLast !== undefined && !/^[1-9]\d*$/.test(rawLast)) {
      console.error(`verify-audit: --last must be a whole number >= 1\n${vaUsage}`);
      process.exitCode = 2;
      break;
    }
    const last = rawLast === undefined ? 10 : Number(rawLast);
    const file = join(memoryRoot, AUDIT_LOG_FILENAME);
    const records = readVerifyAuditLog(file, { limit: last });
    emit(
      { file, total: readVerifyAuditLog(file).length, shown: records.length, records },
      records.length === 0
        ? `no verifyCmd audit records at ${file} (only actually executed isolated runs are ever written)`
        : records.map((record) => `[${record.recordedAt}] ${renderVerifyAuditSummary(record)}`).join('\n\n'),
    );
    break;
  }
  case 'verify-preview': {
    // 8.6.114: read-only static preview — only --json / --home <dir>; unknown options and words are refused before the
    // store is opened (a typo used to be ignored and the preview still claimed to be authoritative).
    const vpProblem = operatorCommandProblem('verify-preview');
    if (vpProblem !== undefined) {
      console.error(vpProblem);
      process.exitCode = 2;
      break;
    }
    // 8.6.181: same fresh-home guard as procedure-tree: no database yet means no active procedures to preview, and
    // previewing must never create memory.db.
    const preview = await withStore(
      (store) => {
        if (store === null) return buildVerifyPreview([]);
        // Round 288 (8.6.233) + 8.6.243 (round 298): the event-time interval is part of "currently valid" (same
        // predicate as the API verify-preview and indexEntries): a future valid_to is live, an expired procedure is
        // not, and a procedure whose valid_from is still in the future has not started yet.
        const vpNow = typeof store.now === 'function' ? store.now() : Date.now();
        const rows = store.db
          .prepare("SELECT id, title, verify_cmd FROM memory WHERE class='procedure' AND status='active' AND (valid_to IS NULL OR valid_to > ?) AND valid_from <= ? AND archived_at IS NULL AND deleted_at IS NULL AND COALESCE(flags, '[]') NOT LIKE '%\"instruction-like\"%' AND COALESCE(flags, '[]') NOT LIKE '%\"index-echo\"%' ORDER BY ord ASC")
          .all(vpNow, vpNow);
        return buildVerifyPreview(rows);
      },
      { readOnly: true },
    );
    emit(
      preview,
      [
        `verifyCmd preview — READ-ONLY, NO COMMAND EXECUTED`,
        `active procedures ${preview.total} · concrete_command ${preview.counts.concrete_command} · template_or_mixed ${preview.counts.template_or_mixed} · prose_or_expression ${preview.counts.prose_or_expression}`,
        `flags ${JSON.stringify(preview.flagCounts)}`,
        ...preview.items.filter((i) => i.category === 'concrete_command').slice(0, 60).map((i) => `  #${String(i.n).padStart(2, '0')} ${i.id} ${i.title.slice(0, 56)} :: [${i.flags.join(', ') || 'no static flag'}]`),
        'NOTE: static preview only; no command executed; concrete_command is not a safety verdict.',
      ].join('\n'),
    );
    break;
  }
  case 'journal': {
    // The human-facing view: what was remembered lately, what is being used, what has sunk.
    //
    // It lives in the CLI rather than in a standalone script because only `scripts/cli.mjs` ships in the
    // published package — a script in `scripts/diag/` is useful to whoever has the checkout and invisible to
    // everyone who installed the plugin. A view nobody can reach is not a feature.
    //
    // Rewritten for the v22 vocabulary (8.6.14). The previous version still spoke the retired trust grades: it
    // filtered "sunk" on `status === 'verified'` (nothing has that status, so the list and its "still fresh" count
    // were always 0), counted `candidate` / `disputed` heads (always 0), read an `applies` column that no longer
    // exists (every entry was labelled "相关时才出现"), and ranked usage by `inject_count` — the prompt-section
    // counter, which is 0 on a default store because recallMode defaults to off. What the product records now is
    // `memory_usage.hit` (each time loci_recall returned the entry to the model) and `read_count` (each loci_get on
    // it), so "in use" ranks by those; `inject_count` is still carried and named for stores that ran index mode.
    // 8.6.114: argument hygiene — only --days=<n> (equals form; malformed values keep their historical fallback to 7
    // days), --json and --home <dir>; anything else is refused before the store is opened.
    const journalProblem = journalCommandProblem();
    if (journalProblem !== undefined) {
      console.error(journalProblem);
      process.exitCode = 2;
      break;
    }
    const daysFlag = argv.find((item) => item.startsWith('--days='));
    const daysAsked = daysFlag === undefined ? 7 : Math.max(1, Number(daysFlag.slice('--days='.length)));
    const days = Number.isFinite(daysAsked) ? daysAsked : 7;
    const report = await withStore((store) => {
      if (store === null) return { rows: [], muNow: 0, withheld: 0, archived: 0 };
      // A whole-library diary, like stats and doctor: it deliberately does not narrow to the shell's cwd. (The old
      // version captured diagnosticScope()'s scopeKeys into the JSON but never applied them, so --scope / --session
      // silently returned every scope; the field is gone rather than pretending to scope the view.)
      // Round 288 (8.6.233): the diary is about currently valid entries; a future valid_to is live now and an expired
      // entry is not (same interval predicate as stats.liveClause / indexEntries / search).
      const journalNow = typeof store.now === 'function' ? store.now() : Date.now();
      const rows = store.db
        .prepare(
          `SELECT m.id, m.title, m.class, m.created_at, m.flags, m.archived_at,
                  COALESCE(u.inject_count, 0) AS injections,
                  COALESCE(u.read_count, 0) AS reads,
                  COALESCE(u.hit, 0) AS hits,
                  u.p_base, u.mu_base,
                  h.status
             FROM memory m JOIN memory_head h ON h.ord = m.ord
             LEFT JOIN memory_usage u ON u.id = m.id
            WHERE (m.valid_to IS NULL OR m.valid_to > ?) AND m.valid_from <= ? AND h.status <> 'deleted' AND m.deleted_at IS NULL
              -- The answer-eval fixture writes invented facts into a scope of its own. They are test data,
              -- not memories, and must never appear in a view a person reads.
              AND m.scope_key NOT LIKE 'session:answer-eval%'
            ORDER BY m.created_at DESC`,
        )
        .all(journalNow, journalNow);
      return {
        rows: rows.map((row) => ({ ...row })),
        muNow: store.muNow(),
        // The counts the rest of the product reports, from the same predicates: the panel's withheld count and the
        // archived total. They are not derived from the list above, which is only the live, current revisions.
        withheld: store.stats({}).withheld,
        archived: store.archivedEntries({ limit: 1 }).total,
      };
    }, { nullWhenMissing: true });

    if (json) {
      console.log(JSON.stringify(report, null, 2));
      break;
    }

    const since = Date.now() - days * 86_400_000;
    const cut = (text, n) => {
      const value = titleLine(text);
      return value.length > n ? `${value.slice(0, n)}…` : value;
    };
    const clock = (ms) => new Date(Number(ms)).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
    const flagsOf = (row) => {
      try {
        const parsed = JSON.parse(row.flags ?? '[]');
        return Array.isArray(parsed) ? parsed : [];
      } catch {
        return [];
      }
    };
    const isWithheld = (row) => flagsOf(row).includes('instruction-like') || flagsOf(row).includes('index-echo');
    const isArchived = (row) => row.archived_at !== null && row.archived_at !== undefined;
    // Only what recall can actually return takes part in the three lists: a withheld or archived entry is not
    // "sunk" for being unused — it is not offered in the first place. Both are reported in the footer instead.
    const live = report.rows.filter((row) => !isWithheld(row) && !isArchived(row));
    const cls = (row) => String(row.class ?? 'episode').padEnd(9);

    const fresh = live.filter((row) => Number(row.created_at) >= since);
    console.log(`\n最近 ${days} 天记了什么  ·  共 ${fresh.length} 条（被扣留或归档的不计入）`);
    for (const row of fresh.slice(0, 15)) {
      console.log(`  ${clock(row.created_at)}  ${cls(row)}  ${cut(row.title, 56)}`);
    }
    if (fresh.length === 0) console.log('  （这段时间没有新记忆）');
    if (fresh.length > 15) console.log(`  …还有 ${fresh.length - 15} 条`);

    // "Used" is what the store can observe: returned by loci_recall (hits), opened by loci_get (reads), or — on a
    // store that ran the optional prompt-section mode — placed in the section (injections). None of them says the
    // model obeyed; the legend below says so in plain words.
    const used = (row) => Number(row.hits) > 0 || Number(row.reads) > 0 || Number(row.injections) > 0;
    const shown = live.filter(used).sort(
      (a, b) => Number(b.hits) - Number(a.hits) || Number(b.reads) - Number(a.reads) || Number(b.injections) - Number(a.injections),
    );
    console.log('\n一直在用的  ·  被 loci_recall 返回给模型的次数（另列打开 / 提示词段注入次数）');
    for (const row of shown.slice(0, 8)) {
      const extra = [
        Number(row.reads) > 0 ? `打开 ${row.reads} 次` : null,
        Number(row.injections) > 0 ? `提示词段注入 ${row.injections} 次` : null,
      ].filter(Boolean);
      console.log(`  ${String(row.hits).padStart(5)} 次召回${extra.length > 0 ? ` · ${extra.join(' · ')}` : ''}  ${cls(row)}  ${cut(row.title, 52)}`);
    }
    if (shown.length === 0) console.log('  （还没有条目被 loci_recall 返回、被打开或注入过）');

    // **"Sunk" is a position, not an age.**
    //
    // The first version used a three-day wall-clock floor, which contradicted the whole design: time here is
    // μ, and a predetermined by calendar has no business deciding what to show. On the signed axis the
    // notion exists on its own — an entry is sinking when it has drifted into the compression region and has
    // never once been used. That is the same fact as before, expressed in the store's own units, and it
    // needs no threshold that grows stale as the store's activity changes.
    const positionOfRow = (row) => positionOf({ pBase: row.p_base, muBase: row.mu_base }, report.muNow);
    const sunk = live
      .filter((row) => {
        if (used(row)) return false;
        const p = positionOfRow(row);
        if (p === null) return false;
        // Left of the habitat and never used: it has travelled without ever being needed.
        return p < 0;
      })
      .sort((a, b) => positionOfRow(a) - positionOfRow(b));
    console.log('\n沉底的  ·  已漂到栖息地左边，且从未被返回、打开或注入');
    for (const row of sunk.slice(0, 10)) {
      const p = positionOfRow(row);
      console.log(`  ${String(Math.round(p)).padStart(6)} μ  ${cls(row)}  ${cut(row.title, 44)}`);
    }
    if (sunk.length === 0) {
      // An empty list needs a reason, or it reads as "the feature is broken". A never-used entry has to cross the
      // whole entrance and the digestion zone before it is left of the habitat — that is `R` + a little, and a
      // young store simply has not advanced that far yet.
      const unused = live.filter((row) => !used(row));
      const stillFresh = unused.filter((row) => {
        const p = positionOfRow(row);
        return p !== null && p >= 0;
      }).length;
      if (unused.length === 0) {
        console.log('  （还没有条目沉底：活跃条目都至少有过一次被返回、打开或注入的记录）');
      } else {
        const untracked = unused.length - stillFresh;
        console.log(`  （还没有条目沉底。尚无使用记录的 ${unused.length} 条里，${stillFresh} 条仍在入口与消化区——`);
        console.log(`   要穿过整段 R 才会出现在这里，本库目前只走了 ${Math.round(report.muNow)} μ${untracked > 0 ? `；另有 ${untracked} 条没有轴上的位置记录` : ''}）`);
      }
    }

    console.log('\n需要你留意的  ·  下面这些不会出现在 loci_recall 的结果里');
    console.log(`  被安全闸门扣留（withheld） ${report.withheld} 条 · 已归档（archived） ${report.archived} 条`);
    if (report.withheld > 0 || report.archived > 0) {
      console.log('  dsh-loci review 列出当前目录 scope 的清单（--all 全部 scope）；已归档的可在面板 Memory → Archive 恢复，被扣留的可在那里 Release from quarantine 释放。');
    }

    console.log('\n怎么读');
    console.log('  · 类别：episode = 经过（发生了什么）；boundary = 边界（必须 / 绝不能怎样）；procedure = 流程（怎么做、怎么验证）。');
    console.log('  · 召回次数（hit）= loci_recall 把这个条目返回给模型、模型确实看到它的次数；打开次数 = 模型用 loci_get 读全文的次数。');
    console.log('  · 次数为 0 不等于没用；「从未被返回、打开或注入」才是硬事实。');
    console.log('  · 这个库不记录「模型是否照做了」——那要观测任务结果，系统看不到。');
    console.log('  · 详细说明：docs/ARCHITECTURE.md');
    break;
  }
  case 'search': {
    // 8.6.96: optional structured filters for the operator search — --class <episode|boundary|procedure> and repeatable
    // --tag <tag> (all named tags must be present, same AND rule as search()'s `tags` filter). Both `--name value` and
    // `--name=value` are read here, and their values never leak into the query text.
    const searchOption = (name) => {
      const values = [];
      for (let i = 1; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === `--${name}`) {
          const value = argv[i + 1];
          // A missing value (or another flag right after) is recorded as '' so the caller refuses it instead of
          // silently dropping the filter.
          values.push(value === undefined || value.startsWith('--') ? '' : value);
        } else if (token.startsWith(`--${name}=`)) {
          values.push(token.slice(name.length + 3));
        }
      }
      return values;
    };
    // 8.6.107: the usage line names --scope and --limit, the two options that round added (in the same order the host
    // `/loci search` shows them). 8.6.109 adds `--cursor <token>` right after --limit: the opaque token a previous page
    // printed as `next cursor: …`, which continues that result set.
    const SEARCH_USAGE = 'usage: dsh-loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
    const classValues = searchOption('class');
    let searchClass;
    if (classValues.length > 1) {
      console.error('search: pass --class at most once');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    if (classValues.length === 1) {
      const wanted = classValues[0].trim().toLowerCase();
      if (!['episode', 'boundary', 'procedure'].includes(wanted)) {
        console.error(`search: unknown class "${classValues[0]}" (expected episode, boundary or procedure)`);
        console.error(SEARCH_USAGE);
        process.exitCode = 2;
        break;
      }
      searchClass = wanted;
    }
    const rawSearchTags = searchOption('tag').map((tag) => tag.trim());
    if (rawSearchTags.some((tag) => tag.length === 0)) {
      console.error('search: --tag needs a non-empty tag name');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    const searchTags = [...new Set(rawSearchTags)];
    // 8.6.107: --scope <session|workspace|project|global> and --limit <1-50> — the CLI counterparts of the host
    // `/loci search` options (8.6.101 / 8.6.102) and of MCP `loci_search`'s `scope` / `limit` arguments. --scope narrows
    // the read set to one scope kind (that kind's key plus the global key — readScopeKeys's rule, same as MCP), and
    // contradicts --all (every scope in the store), so the two are refused together instead of one silently winning.
    // --limit caps the number of hits returned; the default stays 20 (the CLI's own page size). Both accept
    // `--name value` and `--name=value`, and their values never leak into the query text.
    const scopeValues = searchOption('scope');
    let searchScope;
    if (scopeValues.length > 1) {
      console.error('search: pass --scope at most once');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    if (scopeValues.length === 1) {
      const wanted = scopeValues[0].trim().toLowerCase();
      if (!['session', 'workspace', 'project', 'global'].includes(wanted)) {
        console.error(`search: unknown scope "${scopeValues[0]}" (expected session, workspace, project or global)`);
        console.error(SEARCH_USAGE);
        process.exitCode = 2;
        break;
      }
      searchScope = wanted;
    }
    const limitValues = searchOption('limit');
    let searchLimit = 20;
    let limitExplicit = false;
    if (limitValues.length > 1) {
      console.error('search: pass --limit at most once');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    if (limitValues.length === 1) {
      const rawLimit = String(limitValues[0]).trim();
      // Whole numbers only (no sign, decimal point or exponent); 1..50 like the host / MCP limits.
      const limitNumber = /^\d+$/.test(rawLimit) ? Number(rawLimit) : NaN;
      if (!Number.isSafeInteger(limitNumber) || limitNumber < 1 || limitNumber > 50) {
        console.error('search: --limit must be a whole number from 1 to 50');
        console.error(SEARCH_USAGE);
        process.exitCode = 2;
        break;
      }
      searchLimit = limitNumber;
      limitExplicit = true;
    }
    // 8.6.109: --cursor <token> continues a page returned by an earlier search. `search()` already owns the cursor: it
    // is opaque, bound to the query / read set / filters (not to the page size), and returned as `cursor` while hasMore
    // is true. `--cursor value` and `--cursor=value` are accepted; at most once. The token itself is validated by
    // search(): an invalid token and a token that belongs to another query or filter set come back as result.error and
    // are refused below (exit 2) instead of being shown as an empty page.
    const cursorValues = searchOption('cursor');
    if (cursorValues.length > 1) {
      console.error('search: pass --cursor at most once');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    const searchCursor = cursorValues.length === 1 ? cursorValues[0] : undefined;
    // 8.6.110: an undecodable token is refused here, before the store is opened (a refusal must not create a store on a
    // fresh home, and it must not depend on the query text: 8.6.109 only caught it when the query had searchable tokens).
    // The token format belongs to the store's decodeCursor — the same primitive search() uses. Tokens that decode but
    // do not belong to this query/filter set are still reported as result.error === 'cursor-mismatch' below.
    if (searchCursor !== undefined && decodeCursor(searchCursor) === undefined) {
      console.error('search: invalid cursor (pass the --cursor value printed by a previous search)');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    const searchAllScopes = argv.includes('--all');
    if (searchAllScopes && searchScope !== undefined) {
      console.error('search: pass either --all or --scope, not both');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    // 8.6.98: refuse options this subcommand does not know instead of silently skipping them — before this a typo like
    // `search rollout --clas boundary` dropped `--clas` and searched the value as ordinary words. Only the options search
    // reads are accepted: --home, --as-of, --all, --json, --class, --tag (plus the = forms of --class and --tag), and
    // since 8.6.107 --scope and --limit (plus their = forms), since 8.6.109 --cursor (plus its = form).
    const SEARCH_OPTIONS = new Set(['--home', '--as-of', '--all', '--json', '--class', '--tag', '--scope', '--limit', '--cursor']);
    const unknownOption = argv.slice(1).find((token) => token.startsWith('--')
      && !SEARCH_OPTIONS.has(token) && !token.startsWith('--class=') && !token.startsWith('--tag=')
      && !token.startsWith('--scope=') && !token.startsWith('--limit=') && !token.startsWith('--cursor='));
    if (unknownOption !== undefined) {
      console.error(`search: unknown option ${unknownOption}`);
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    // Query text = every positional token. Flag values (--home <dir>, --as-of <date>, --class <c>, --tag <t>, --scope <s>,
    // --limit <n>) must not leak into the query: before this, `search semver --as-of 2026-12-20` searched for
    // "semver 2026-12-20".
    const queryTokens = [];
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--home' || token === '--as-of' || token === '--class' || token === '--tag' || token === '--scope' || token === '--limit' || token === '--cursor') { i += 1; continue; }
      if (token.startsWith('--')) continue;
      queryTokens.push(token);
    }
    const query = queryTokens.join(' ').trim();
    if (query.length === 0) {
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    // `verified` and `candidate` were statuses before migration 17 collapsed them into `active`; a filter naming values
    // that no longer exist matches nothing, so `search` from the CLI returned an empty list for any non-empty store.
    const asOfRaw = flag('as-of');
    let asOf;
    if (asOfRaw !== undefined && asOfRaw !== true) {
      // Strict ISO 8601, same parser and rules as the host tools / API / MCP (asof.js): bare date or offset-less
      // timestamp is UTC; impossible dates and non-ISO strings are refused rather than rolled over.
      try {
        asOf = parseAsOfInstant(String(asOfRaw));
      } catch {
        // This is inside the withStore callback, not the switch: `break` here is a syntax error, and returning undefined tells
        // the caller below to print nothing.
        console.error('--as-of must be an ISO 8601 date or timestamp');
        process.exitCode = 2;
        break;
      }
    }
    const result = await withStore(async (store) => {
      if (store === null) {
        const emptyPage = { total: 0, matchedTotal: 0, partial: false, returned: 0, limit: searchLimit, hasMore: false, cursor: null, channels: [], tookMs: 0, hits: [] };
        if (searchCursor !== undefined) return { ...emptyPage, error: decodeCursor(searchCursor) === undefined ? 'cursor-invalid' : 'cursor-mismatch' };
        return emptyPage;
      }
      // Default stays the current directory's scope (the same restriction the model's recall has). --all searches
      // every scope in the store, like `review --all`; without it a person running the CLI from an unrelated folder
      // used to get "total=0" with no hint that their memories lived in another workspace scope. 8.6.107: --scope narrows
      // to one scope kind (that kind's key plus the global key) — the same readScopeKeys call the host / MCP surfaces use.
      let scopeKeys;
      let scopes;
      if (searchAllScopes) {
        scopes = { workspace: undefined };
        scopeKeys = store.allScopeKeys();
      } else {
        ({ scopes } = sessionsScope());
        scopeKeys = readScopeKeys(scopes, { scope: searchScope, includeGlobal: true });
      }
      return search(store, {
        query,
        scopeKeys,
        asOf,
        ...(searchClass === undefined ? {} : { classes: [searchClass] }),
        ...(searchTags.length === 0 ? {} : { tags: searchTags }),
        statuses: ['active'],
        limit: searchLimit,
        ...(searchCursor === undefined ? {} : { cursor: searchCursor }),
        detail: 'snippet',
        channel: store.embedding,
        sessionId: 'cli',
        scopeKey: scopes.workspace,
      });
    }, { nullWhenMissing: true });
    if (result === undefined) break;
    // 8.6.109: a rejected cursor is an error, never an empty page — otherwise "the cursor is invalid / belongs to
    // another search" would read exactly like "there are no more hits".
    if (result.error === 'cursor-invalid') {
      console.error('search: invalid cursor (pass the --cursor value printed by a previous search)');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    if (result.error === 'cursor-mismatch') {
      console.error('search: cursor does not match this query or its filters (run the search again to get a fresh cursor)');
      console.error(SEARCH_USAGE);
      process.exitCode = 2;
      break;
    }
    const asOfNote = Number.isFinite(asOf) ? `as of ${new Date(asOf).toISOString()}` : undefined;
    // JSON `scope` names what was read: 'all' with --all, the scope kind with --scope, 'cwd' otherwise (the value it
    // already had before 8.6.107).
    if (json) console.log(JSON.stringify({ ...result, asOf: asOf ?? null, scope: searchAllScopes ? 'all' : searchScope === undefined ? 'cwd' : searchScope }, null, 2));
    else {
      // An answer about the past must say so, and every hit line names its class like loci_recall / loci_search do.
      // 8.6.107: the header also names an explicit --scope and an explicit --limit (order: as of → all scopes → scope →
      // class → tags → limit, the same order the host /loci search uses).
      console.log(`total=${result.total} matched=${result.matchedTotal} partial=${result.partial} took=${result.tookMs}ms${asOfNote === undefined ? '' : ` · ${asOfNote}`}${searchAllScopes ? ' · all scopes' : ''}${searchScope === undefined ? '' : ` · scope ${searchScope}`}${searchClass === undefined ? '' : ` · class ${searchClass}`}${searchTags.length === 0 ? '' : ` · tags ${searchTags.join(' + ')}`}${limitExplicit ? ` · limit ${searchLimit}` : ''}${searchCursor === undefined ? '' : ' · cursor'}`);
      // 8.6.96: under the tag filter `total` is the post-filter hit count while `matched`/`partial` are the lexical counts
      // computed before the filter (search() semantics, unchanged) — say so instead of leaving a puzzling 0 matched=3.
      if (searchTags.length > 0) console.log('note: total counts only hits carrying every named tag; matched/partial are the lexical match counts before the tag filter');
      for (const hit of result.hits) {
        console.log(`${hit.id} · ${hit.class ?? 'entry'} · ${formatDate(hit.validFrom)} · ${titleLine(hit.title)}`);
        if (hit.snippet) console.log(`   ${hit.snippet.replace(/\s+/g, ' ').slice(0, 200)}`);
        // 8.6.91: hits carry flags now; a secret-redacted hit explains its cut value (same sentence as loci_get / recall).
        if (Array.isArray(hit.flags) && hit.flags.includes('secret-redacted')) console.log('   note: a credential-like string was redacted before storage');
      }
      // 8.6.85: option C — the gate must not make withheld entries silently invisible on the search surface. `search()`
      // always returns `withheld`: the count of withheld entries under this search's structured filters (scope, class,
      // as-of — not the query text). The JSON path already carried it, the human path used to drop it.
      if (Number(result.withheld) > 0) {
        // 8.6.107: with --scope the count is over the keys that scope reads (its kind plus global), and the review hint
        // widens to `--all` because the held entries may live outside this project. Default and --all wording unchanged.
        const withheldWhere = searchAllScopes ? 'in this store' : searchScope === undefined ? 'in this scope' : `in the scopes --scope ${searchScope} reads`;
        const withheldReview = searchAllScopes || searchScope !== undefined ? 'dsh-loci review --all' : 'dsh-loci review';
        console.log(`withheld: ${result.withheld} entr${Number(result.withheld) === 1 ? 'y' : 'ies'} ${withheldWhere} withheld by the safety gate (instruction-shaped or index-echo) and not searchable · ${withheldReview} lists withheld entries`);
      }
      if (result.total === 0 && !searchAllScopes) {
        if (searchScope === undefined) console.log('note: searched only the scope of the current directory. Pass --all to search every scope in this store.');
        else console.log(`note: searched only the scopes --scope ${searchScope} reads. Pass --all to search every scope in this store.`);
      }
      // 8.6.109: when more hits exist, hand over the opaque cursor printed as `next cursor: <token>` (the same wording
      // MCP loci_search uses); JSON carries the same token in its existing `cursor` field.
      if (result.hasMore && typeof result.cursor === 'string' && result.cursor.length > 0) console.log(`next cursor: ${result.cursor}`);
    }
    break;
  }
  case 'show': {
    // Read-only full view of one memory by id: the operator counterpart of the model's loci_get and of the panel's
    // detail view. Search returns snippets and a list; before this there was no terminal way to read one known id in
    // full (body, class fields, evidence, lineage, revision history) without opening the SQLite file. Explicit by-id
    // reads are store-wide like archive/restore/verify/boundary-op — the CLI operator names the id. Reading never
    // counts as usage, and verifyCmd is only printed as text, never executed. The store is opened readOnly: true, so a
    // question never creates a fresh home's database or migrates an older one (8.6.39; 8.6.38 opened it writable).
    const SHOW_USAGE = 'usage: dsh-loci show <id> [--rev <n>] [--as-of <iso>] [--json]';
    // Collect the values of one option in both the `--name value` and `--name=value` forms. More than one occurrence
    // is refused below instead of silently picking one.
    const showFlagValues = (name) => {
      const values = [];
      const eqPrefix = `--${name}=`;
      for (let i = 1; i < argv.length; i += 1) {
        const token = argv[i];
        if (token === `--${name}`) {
          const value = argv[i + 1];
          values.push(value === undefined || value.startsWith('--') ? '' : value);
        } else if (token.startsWith(eqPrefix)) {
          values.push(token.slice(eqPrefix.length));
        }
      }
      return values;
    };
    const showPositionals = [];
    let showUnknownOption;
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (token === '--home' || token === '--rev' || token === '--as-of') {
        const value = argv[i + 1];
        if (value !== undefined && !value.startsWith('--')) i += 1;
        continue;
      }
      if (token === '--json' || token.startsWith('--rev=') || token.startsWith('--as-of=')) continue;
      if (token.startsWith('--')) { showUnknownOption = token; break; }
      showPositionals.push(token);
    }
    if (showUnknownOption !== undefined) {
      console.error(`unknown option for show: ${showUnknownOption}`);
      console.error(SHOW_USAGE);
      process.exitCode = 2;
      break;
    }
    if (showPositionals.length > 1) {
      console.error(`unexpected argument: ${showPositionals[1]} (show takes exactly one id)`);
      console.error(SHOW_USAGE);
      process.exitCode = 2;
      break;
    }
    const showId = showPositionals[0];
    if (showId === undefined || showId === '') {
      console.error(SHOW_USAGE);
      process.exitCode = 2;
      break;
    }
    const revValues = showFlagValues('rev');
    if (revValues.length > 1) {
      console.error('--rev given more than once');
      process.exitCode = 2;
      break;
    }
    let showRevision;
    if (revValues.length === 1) {
      const revRaw = revValues[0];
      if (!/^[1-9][0-9]*$/.test(String(revRaw)) || !Number.isSafeInteger(Number(revRaw))) {
        console.error('--rev must be a positive integer');
        process.exitCode = 2;
        break;
      }
      showRevision = Number(revRaw);
    }
    const asOfValues = showFlagValues('as-of');
    if (asOfValues.length > 1) {
      console.error('--as-of given more than once');
      process.exitCode = 2;
      break;
    }
    let showAsOf;
    if (asOfValues.length === 1) {
      try {
        showAsOf = parseAsOfInstant(String(asOfValues[0]));
      } catch {
        console.error('--as-of must be an ISO 8601 date or timestamp');
        process.exitCode = 2;
        break;
      }
    }
    if (showRevision !== undefined && showAsOf !== undefined) {
      console.error('pass either --rev or --as-of, not both');
      process.exitCode = 2;
      break;
    }
    let shown;
    try {
      shown = await withStore((store) => {
        // withStore({ readOnly: true }) hands null when there is no database yet and creates nothing.
        if (store === null) throw new Error(`memory not found: ${showId}`);
        let read;
        if (showAsOf !== undefined) {
          read = store.getAsOf(showId, showAsOf, { includeHistory: true });
        } else if (showRevision !== undefined) {
          // Distinguish "no such memory" from "no such revision of an existing memory": store.get throws the same
          // MemoryNotFoundError for both, so look the memory up first and name the missing revision.
          store.get(showId, { includeHistory: false });
          try {
            read = store.get(showId, { revision: showRevision, includeHistory: true });
          } catch (error) {
            const message = String(error?.message ?? error);
            if (message.startsWith('memory not found')) throw new Error(`${showId} has no revision ${showRevision}`);
            throw error;
          }
        } else {
          read = store.get(showId, { includeHistory: true });
        }
        if (read.entry !== undefined && read.entry !== null) attachPathLabels(store, [read.entry]);
        // 8.6.82: a CURRENT-head read also answers "where does this entry stand right now" — the same read-only
        // muPositions() evaluation the panel card and panel detail use (axis region, p, age, usage counters, and the
        // byte budget against suggested/hard/floor). Historical reads (--rev / --as-of) describe a past revision and
        // carry no present-day position. A soft-deleted row (status deleted) is not in muPositions() and carries
        // none; an archived row is still tracked by the axis and keeps its position/budget.
        // 8.6.83: a CURRENT-head read of a procedure also carries the same goal -> when -> outcome branch context the
        // model's loci_get attaches (readProcedureForest, store-wide like the procedure-tree command; withheld rows
        // stay out per Z.122). Historical reads describe a past world and get neither. Best effort: both are optional
        // context and the entry itself is still a complete answer.
        const extra = {};
        if (showAsOf === undefined && showRevision === undefined && read.entry !== undefined && read.entry !== null) {
          try {
            const position = store.muPositions().entries.find((row) => row.id === showId);
            if (position !== undefined) {
              extra.axis = {
                region: position.region,
                tracked: position.tracked === true,
                p: position.p,
                age: position.age,
                sinceRecall: position.sinceRecall,
                sinceActive: position.sinceActive,
                reads: position.reads,
                hit: position.hit,
                injections: position.injections,
                bytes: position.bytes,
                budget: position.budget,
              };
            }
          } catch {
            /* axis context is optional; the entry itself is still a complete answer */
          }
          if (read.entry.class === 'procedure') {
            try {
              const branches = procedureBranchContext(store, read.entry, {});
              if (branches !== null) extra.procedureBranches = branches;
            } catch {
              /* branch context is context only; the entry itself is still a complete answer */
            }
          }
        }
        return Object.keys(extra).length > 0 ? { ...read, ...extra } : read;
      }, { readOnly: true });
    } catch (error) {
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), id: showId }, null, 2));
      else console.error('show failed: ' + String(error?.message ?? error));
      process.exitCode = 1;
      break;
    }
    if (shown === undefined) break;
    const entry = shown.entry ?? null;
    if (json) {
      console.log(JSON.stringify({ entry, history: shown.history ?? [], ...(shown.axis !== undefined ? { axis: shown.axis } : {}), ...(shown.procedureBranches !== undefined ? { procedureBranches: shown.procedureBranches } : {}), ...(showAsOf !== undefined ? { asOf: shown.asOf } : {}) }, null, 2));
      break;
    }
    const stamp = (ms) => (typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : '—');
    if (entry === null) {
      console.log(`no revision of ${showId} was current at ${new Date(shown.asOf ?? showAsOf).toISOString()}`);
      break;
    }
    const historical = showAsOf !== undefined;
    const statusText = historical && (entry.status === 'superseded' || entry.status === 'deleted') ? `${entry.status} later` : entry.status;
    const lines = [];
    // 8.6.172 (round 221): scopeLabel is stored as supplied (Store.write keeps it raw); fold it like the title line so
    // a whitespace label cannot split the show header.
    lines.push(`${entry.id}@${entry.revision} · ${entry.class ?? 'episode'} · ${statusText} · ${entry.scope}:${titleLine(entry.scopeLabel)}${historical ? ` · as of ${new Date(shown.asOf ?? showAsOf).toISOString()}` : ''}`);
    lines.push(`title: ${titleLine(entry.title)}`);
    lines.push(`saved: ${stamp(entry.recordedAt ?? entry.createdAt)}`);
    lines.push(`valid: ${stamp(entry.validFrom)} → ${entry.validTo === null || entry.validTo === undefined ? 'now' : stamp(entry.validTo)}`);
    if (typeof entry.archivedAt === 'number') lines.push(`archived: ${stamp(entry.archivedAt)}`);
    if (typeof entry.deletedAt === 'number') lines.push(`deleted: ${stamp(entry.deletedAt)}`);
    if (entry.pinned) lines.push('pinned');
    // 8.6.86: flags are part of reading an entry correctly. A withheld (quarantined) entry looks exactly like an
    // ordinary active one otherwise — the gate is a flag, not a status — so the operator view says both which flags
    // the entry carries and, for quarantine flags, that recall/search/injection leave it out until a person releases
    // it (the same fact the model's loci_get render states). Other flags (secret-redacted, imported, curated, …) are
    // listed as stored.
    const entryFlags = Array.isArray(entry.flags) ? entry.flags.filter((flag) => typeof flag === 'string' && flag.length > 0) : [];
    if (entryFlags.length > 0) lines.push(`flags: ${entryFlags.join(', ')}`);
    // 8.6.87: the model-side loci_get render has always explained a secret-redacted flag; the operator view now does
    // too (the redacted body alone does not say a credential was removed).
    if (entryFlags.includes('secret-redacted')) lines.push('note: a credential-like string was redacted before storage');
    const quarantinedFlags = entryFlags.filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
    if (quarantinedFlags.length > 0) {
      lines.push(`withheld (${quarantinedFlags.join(', ')}) — the safety gate keeps this out of recall, search and injection; a person can release it from quarantine (dsh-loci review · panel Archive → Quarantined)`);
    }
    if (shown.axis !== undefined) {
      const axis = shown.axis;
      const mu = (value) => (typeof value === 'number' && Number.isFinite(value) ? `${value.toFixed(1)} μ` : null);
      const where = [`region ${axis.region}`, axis.tracked ? `p ${mu(axis.p) ?? '?'}` : 'p not tracked'];
      for (const [label, value] of [['age', axis.age], ['since recall', axis.sinceRecall], ['since active', axis.sinceActive]]) {
        const text = mu(value);
        if (text !== null) where.push(`${label} ${text}`);
      }
      lines.push(`axis: ${where.join(' · ')}`);
      const budget = axis.budget;
      if (budget !== null && typeof budget === 'object') {
        lines.push(`budget: ${budget.bytes ?? '?'} B / suggested ${budget.suggested} B / hard ${budget.hard} B / floor ${budget.floor} B · over ${budget.over}`);
      }
      lines.push(`usage: opened ${axis.reads} · recalled ${axis.hit} · injected ${axis.injections}`);
    }
    // 8.6.172 (round 221): current writes fold tags at storage, but legacy rows written before that cleaning can
    // still carry whitespace in a tag; fold each tag on the human line like the host tool has done since 8.6.58.
    if (Array.isArray(entry.tags) && entry.tags.length > 0) lines.push(`tags: ${entry.tags.map((tag) => titleLine(tag)).join(', ')}`);
    // 8.6.169 (round 218): source is a single-line label too (cleanText keeps newlines/tabs in sourceRef); same folding as the title line.
    if (typeof entry.sourceRef === 'string' && entry.sourceRef.length > 0) lines.push(`source: ${titleLine(entry.sourceRef)}`);
    if (Array.isArray(entry.pathLabels) && entry.pathLabels.length > 0) {
      // 8.6.169: provenance labels (e.g. a sessionTitle) can carry newlines; fold each label like the title line.
      lines.push(`from: ${entry.pathLabels.map((node) => `${titleLine(node.label || node.id)} [${node.kind}]`).join(' › ')}`);
    }
    // Human view: CRLF/CR become line feeds so a stored carriage return cannot overwrite a terminal line; --json keeps
    // the body exactly as stored (reviewer-r81 N3; 8.6.39).
    lines.push('', String(entry.body ?? '').replace(/\r\n?/g, '\n'));
    // v15 renamed the old lesson columns: pattern/fix/prevents are attempt/next_step/outcome on disk and
    // attempt/next/outcome in mapRow. 8.6.38 listed the pre-v15 names too, which could never print; removed in 8.6.39.
    for (const [label, value] of [
      ['attempt', entry.attempt],
      ['next', entry.next],
      ['outcome', entry.outcome],
      ['when', entry.whenCondition],
    ]) {
      if (typeof value === 'string' && value.length > 0) {
        // 8.6.167: metadata labels are single lines. Stored lesson fields pass cleanText, which keeps newlines, and
        // procedure fields are stored raw; a newline or ANSI CSI in them used to forge extra `loci show` lines / act
        // on the terminal. Same outlineFragment as the procedure outline (8.6.165) and branch lines (8.6.166).
        const text = outlineFragment(value);
        if (text.length > 0) lines.push(`${label}: ${text}`);
      }
    }
    if (entry.class === 'procedure') {
      if (typeof entry.goal === 'string' && entry.goal.length > 0) {
        const goal = outlineFragment(entry.goal);
        if (goal.length > 0) lines.push(`goal: ${goal}`);
      }
      if (typeof entry.outcomeKey === 'string' && entry.outcomeKey.length > 0) {
        const outcomeKey = outlineFragment(entry.outcomeKey);
        if (outcomeKey.length > 0) lines.push(`outcome key: ${outcomeKey}`);
      }
      // Steps are strings in the write contract, but a direct write/import can leave other JSON values; render those
      // as JSON instead of JavaScript coercions such as "[object Object]" (reviewer-r81 N3; 8.6.39).
      if (Array.isArray(entry.steps) && entry.steps.length > 0) {
        entry.steps.forEach((step, index) => {
          const text = typeof step === 'string' ? outlineFragment(step) : JSON.stringify(step);
          if (text !== undefined && text.length > 0) lines.push(`step ${index + 1}: ${text}`);
        });
      }
      if (typeof entry.verifyCmd === 'string' && entry.verifyCmd.length > 0) {
        const verify = outlineFragment(entry.verifyCmd);
        if (verify.length > 0) lines.push(`verify (not run yet): ${verify}`);
      }
      if (shown.procedureBranches !== undefined) {
        // 8.6.83: the branch context `loci_get` attaches for a current procedure (Z.122 excludes withheld rows).
        for (const line of formatProcedureBranchLines(shown.procedureBranches)) lines.push(line);
      }
    }
    if (entry.class === 'boundary') {
      lines.push(`strength: ${entry.strength ?? 'hard'}`);
      if (Array.isArray(entry.exceptions) && entry.exceptions.length > 0) {
        for (const exception of entry.exceptions) lines.push(`exception: ${JSON.stringify(String(exception))}`);
      }
      if (entry.lineage && typeof entry.lineage === 'object' && Object.keys(entry.lineage).length > 0) {
        lines.push(`lineage: ${JSON.stringify(entry.lineage).slice(0, 400)}`);
      }
    }
    const quote = entry.evidence?.quote;
    // JSON-quote the evidence so embedded quotes, backslashes and newlines cannot forge or break the human line; for
    // ordinary text this looks exactly like before ("observed …"). --json already carries the raw string (8.6.39).
    // 8.6.176 (round 225): fold the stored sourceSession label after the quote (the quote itself is JSON-escaped, but
    // the session suffix used to print raw and a newline there split the human `show` line).
    if (typeof quote === 'string' && quote.length > 0) lines.push('', `evidence: ${JSON.stringify(quote)}${entry.sourceSession ? ` (session ${titleLine(entry.sourceSession)})` : ''}`);
    const history = Array.isArray(shown.history) ? shown.history : [];
    if (history.length > 0) {
      lines.push('', `history: ${history.length} revision${history.length === 1 ? '' : 's'}`);
      for (const revision of history) {
        lines.push(`- r${revision.revision} ${revision.status} ${formatDate(revision.validFrom)}→${revision.validTo === null || revision.validTo === undefined ? 'now' : formatDate(revision.validTo)}${revision.supersededBy ? ` → ${revision.supersededBy}` : ''}`);
      }
    }
    console.log(lines.join('\n'));
    break;
  }
  case 'exempt': {
    // The memory manager must never be shown memory. This command is how an operator declares
    // or lifts that, because the exemption has to be a stored fact: a manager that has already
    // been injected once has already been shaped.
    // 8.6.108: validate before touching the store. `--allow` / `--reason` without `--session` used to fall through to
    // the listing (so `exempt --allow` looked like it lifted something and did not); they are refused instead.
    const operatorProblem = operatorCommandProblem('exempt');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    if (!argv.includes('--session') && (argv.includes('--allow') || argv.includes('--reason'))) {
      console.error(`exempt: option --${argv.includes('--allow') ? 'allow' : 'reason'} needs --session <id>`);
      console.error(OPERATOR_COMMAND_OPTIONS.exempt.usage);
      process.exitCode = 2;
      break;
    }
    // 8.6.139: an empty --session value (`exempt --session ''`) used to pass every check, hit the store's empty-id
    // guard (which returns false without writing) and still print "will never receive a memory section" with exit 0 —
    // a false success for a session that was not exempted. Refuse it like a missing value, before the store opens.
    // 8.6.142: a whitespace-only id (`exempt --session '   '`) was accepted and stored: the row printed a success
    // message and appeared in the listing, but injectionExemptReason compares the stored id against a real session id
    // with exact string equality, so such a row can never match any conversation. Blank ids are refused the same way;
    // non-blank ids are still stored verbatim (never trimmed).
    const sessionValue = flag('session');
    if (typeof sessionValue === 'string' && sessionValue.trim() === '') {
      console.error('exempt: option --session needs a value');
      console.error(OPERATOR_COMMAND_OPTIONS.exempt.usage);
      process.exitCode = 2;
      break;
    }
    await withStore((store) => {
      const sessionId = flag('session');
      if (sessionId === undefined) {
        const rows = store.listInjectionExempt();
        if (json) console.log(JSON.stringify(rows, null, 2));
        else if (rows.length === 0) console.log('no session is exempt from injection');
        // 8.6.172 (round 221): an exemption stores the session id and reason verbatim (operator supplied); fold both
        // labels on the human listing so whitespace there cannot forge extra lines (--json keeps the raw strings).
        else for (const row of rows) console.log(`  ${titleLine(row.session_id)} · ${titleLine(row.reason ?? '')}`);
        return;
      }
      if (argv.includes('--allow')) {
        // 8.6.139: `--json` was advertised in the usage line but the mutation paths printed human text only
        // (`exempt --session X --json` / `--allow --json`). They now emit the outcome with the listing's field names.
        const removed = store.allowInjection(sessionId);
        emit({ session_id: sessionId, exempt: false, removed }, removed ? `${titleLine(sessionId)} may be injected again` : `${titleLine(sessionId)} was not exempt`);
        return;
      }
      // 8.6.143: a blank --reason (`exempt --session X --reason ''` or only spaces/tabs/newlines) was stored and
      // printed verbatim, so the listing showed `X · ` with nothing after the dot even though the documented default
      // is a reason. A value whose trim() is empty carries no reason: use the same default as when --reason is
      // omitted; non-blank reasons are still stored verbatim (never trimmed).
      const rawReason = flag('reason');
      const reason = rawReason === undefined || rawReason.trim() === '' ? 'memory manager' : rawReason;
      store.exemptFromInjection(sessionId, reason);
      emit(
        { session_id: sessionId, exempt: true, reason },
        `${titleLine(sessionId)} will never receive a memory section\nuse --allow to lift it; the section is empty for this session either way,\nbut the tools (loci_search, loci_get) still work — reading is not being shaped.`,
      );
    });
    break;
  }

  case 'review': {
    const problem = simpleCommandProblem('review');
    if (problem !== undefined) {
      console.error(problem);
      process.exitCode = 2;
      break;
    }
    await withStore((store) => {
      // A terminal command describes the directory it runs in, so say which one. Otherwise "0 withheld" cannot be told
      // apart from "wrong directory". The v1 candidate / disputed queue was retired (status is lifecycle only:
      // active | superseded | deleted), so those queries always returned 0 and the "approve with --status" advice was
      // refused by verify. What a person can actually review now is what the safety gate withheld and what was set aside.
      const { scopes, scopeKeys } = argv.includes('--all')
        ? { scopes: { labels: { workspace: '(all scopes)' } }, scopeKeys: store === null ? [] : store.allScopeKeys() }
        : sessionsScope();
      const withheld = store === null ? { entries: [], total: 0 } : store.quarantinedEntries({ scopeKeys, limit: 50 });
      const archived = store === null ? { entries: [], total: 0 } : store.archivedEntries({ scopeKeys, limit: 50 });
      // A scoped review describes the directory it runs in; entries set aside or withheld in another workspace would
      // make "nothing withheld or archived in this scope" look like an empty store. Count what else exists across the
      // store and point at --all — the count only, never the other scopes' titles (8.6.33).
      let elsewhere = null;
      if (!argv.includes('--all') && store !== null) {
        const allWithheld = store.quarantinedEntries({ scopeKeys: store.allScopeKeys(), limit: 1 }).total;
        const allArchived = store.archivedEntries({ limit: 1 }).total;
        const otherWithheld = Math.max(0, allWithheld - withheld.total);
        const otherArchived = Math.max(0, allArchived - archived.total);
        if (otherWithheld > 0 || otherArchived > 0) elsewhere = { withheld: otherWithheld, archived: otherArchived };
      }
      if (json) console.log(JSON.stringify({ scope: scopes.labels.workspace, withheld, archived }, null, 2));
      else {
        console.log(`scope ${scopes.labels.workspace}`);
        console.log(`withheld (quarantined) ${withheld.total} · archived ${archived.total}`);
        // 8.6.87: a person reviewing withheld entries should see WHY each one is held — the quarantine flags the
        // sanitiser wrote (instruction-like / index-echo) — before opening it with `show <id>` to read the text.
        for (const item of withheld.entries) {
          const reasons = (Array.isArray(item.flags) ? item.flags : []).filter((flag) => flag === 'instruction-like' || flag === 'index-echo');
          console.log(`  withheld  ${item.id} · ${item.class ?? 'entry'} · ${titleLine(item.title)}${reasons.length > 0 ? ` · quarantine: ${reasons.join(', ')}` : ''}`);
        }
        for (const item of archived.entries) console.log(`  archived  ${item.id} · ${item.class ?? 'entry'} · ${titleLine(item.title)}`);
        if (withheld.total === 0 && archived.total === 0) console.log('nothing withheld or archived in this scope');
        if (withheld.total > withheld.entries.length || archived.total > archived.entries.length) console.log('(listing the first 50 of each; totals are complete)');
        if (elsewhere !== null) console.log(`other scopes: ${elsewhere.withheld} withheld · ${elsewhere.archived} archived (use --all to list them)`);
        if (withheld.total > 0) console.log("withheld entries stay out of recall, search and injection; they are listed here and in the panel Archive tab, where a person can release one from quarantine (Release from quarantine), or from the command line: dsh-loci release-quarantine <id> [--reason '<text>']");
        if (archived.total > 0) console.log('archived entries are kept aside; restore one from the panel (Memory → Archive), POST /api/loci/archive, or dsh-loci restore <id>');
      }
    }, { nullWhenMissing: true });
    break;
  }
  // A person pinning an entry (or lifting the pin). The tool surface deliberately has no equivalent — the model must
  // never be able to grant trust — the panel is the GUI door, this is the other one, and both are human-typed.
  case 'verify': {
    // v19 made verification pin-only: the trust grades are gone, and "hold this entry steady" is the one verdict a person can pass.
    // The old status argument keeps its own explicit refusal instead of being reported as merely unknown.
    if (argv.slice(1).some((token) => token === '--status' || token.startsWith('--status='))) {
      console.error('the trust grades were removed; verify pins an entry. Use --unpin to lift the pin.');
      process.exitCode = 2;
      break;
    }
    // 8.6.108: `verify --id x --unpn` used to pin instead of unpinning; any option verify does not read is refused now.
    const operatorProblem = operatorCommandProblem('verify');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const id = flag('id');
    if (id === undefined || id === '') {
      console.error('verify needs --id <memory id>');
      process.exitCode = 2;
      break;
    }
    const unpin = has('unpin');
    await withStore((store) => {
      try {
        const result = store.setPinned(id, !unpin, 'cli');
        emit(result, `${id} → ${unpin ? 'unpinned' : 'pinned'}`);
      } catch (error) {
        // 8.6.141: a missing id used to escape as an uncaught store error — Node printed a source line and stack
        // trace on stderr even with --json, and stdout stayed empty. Report it like archive / restore / purge:
        // exit 1, JSON {error, action:'verify'} on stdout when --json was asked for, otherwise one clean stderr line.
        if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), action: 'verify' }, null, 2));
        else console.error('verify failed: ' + String(error?.message ?? error));
        process.exitCode = 1;
      }
    });
    break;
  }
  case 'export': {
    const problem = simpleCommandProblem('export');
    if (problem !== undefined) {
      console.error(problem);
      process.exitCode = 2;
      break;
    }
    await withStore((store) => {
      // 8.6.182: exporting an empty fresh home is a read-only store question plus the normal export files; it must not
      // create memory.db just to discover there are zero entries to project.
      const emptyStore = { allHeadIds: () => [], get: () => ({}) };
      const result = exportMarkdown(store === null ? emptyStore : store, paths);
      emit(result, `wrote ${result.files} files (${result.bytes} bytes) · ${result.exportFile}`);
    }, { nullWhenMissing: true });
    break;
  }
  case 'import': {
    // 8.6.108: `import --dir d --dryrun` used to import for real (the typo was ignored). Validate first.
    const operatorProblem = operatorCommandProblem('import');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    await withStore((store) => {
      try {
        const dir = flag('dir');
        const from = flag('from');
        // `--from` selects a foreign format; without it the directory is read as
        // Loci's own Markdown projection.
        if (from !== undefined && from !== '') {
          const result = importPeer(store, {
            from,
            dir,
            scopeKey: flag('scope-key'),
            scopeLabel: flag('scope-label'),
            dryRun: has('dry-run'),
          });
          emit(result, `imported ${result.imported} from ${result.from} · read ${result.read}`);
          // 8.6.147: peer imports can carry per-file problems now (a link leaving --dir, a dangling link, an unreadable
          // topic file). Print them the way the Loci-format import already prints its per-file errors.
          for (const error of result.errors.slice(0, 10)) console.error(`  ${error.file}: ${error.error}`);
          return result;
        }
        const result = importMarkdown(store, paths, dir === undefined ? {} : { dir });
        emit(result, `imported ${result.imported} · skipped ${result.skipped} · errors ${result.errors.length}`);
        for (const error of result.errors.slice(0, 10)) console.error(`  ${error.file}: ${error.error}`);
        return result;
      } catch (error) {
        // 8.6.141: an import that throws (a missing or refused directory, an unknown --from) used to escape as an
        // uncaught error with a source line and stack trace — even with --json. Report it cleanly instead.
        if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), action: 'import' }, null, 2));
        else console.error('import failed: ' + String(error?.message ?? error));
        process.exitCode = 1;
      }
    });
    break;
  }
  case 'reindex': {
    const operatorProblem = operatorCommandProblem('reindex');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    await withStore((store) => {
      const result = store.reindex();
      emit(result, `reindexed ${result.rows} revisions · ${result.tokens} tokens`);
    });
    break;
  }
  case 'maintenance': {
    const problem = simpleCommandProblem('maintenance');
    if (problem !== undefined) {
      console.error(problem);
      process.exitCode = 2;
      break;
    }
    await withStore((store) => {
      const result = store.maintenance();
      emit(result, `maintenance ${JSON.stringify(result)}`);
    });
    break;
  }
  case 'snapshots': {
    // Previously unreachable: the block sat after the switch, so it printed help
    // and exited 2 before ever listing anything.
    const operatorProblem = operatorCommandProblem('snapshots');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const dir = paths.backups;
    // 8.6.150: list snapshots only (same candidate list as newestBackup: snapshot-shaped regular files, newest
    // first, so files[0] is what a plain `rollback` would restore) and print one name per line. Before this the
    // raw readdir names were printed — directories, temp files and unrelated .db files included — joined by a
    // literal backslash-n instead of a newline.
    const files = listSnapshots(dir);
    emit({ dir, files }, files.length === 0 ? 'no snapshots' : files.join('\n'));
    break;
  }
  case 'snapshot': {
    // The backup path that actually works before an upgrade: one consistent file
    // produced by SQLite itself (VACUUM INTO), not a Markdown projection.
    // 8.6.108: `snapshot --lable x` used to write a snapshot labelled "manual" regardless; validate first.
    const operatorProblem = operatorCommandProblem('snapshot');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const label = flag('label') ?? 'manual';
    ensureMemoryRoot(memoryRoot);
    const store = new Store({ memoryRoot, paths, config: effectiveConfig({ home }), pluginVersion: PLUGIN_VERSION });
    try {
      const file = store.snapshot(label);
      emit({ file, label }, `snapshot ${file}`);
    } finally {
      store.close();
    }
    break;
  }
  case 'migrate': {
    // 8.6.108: `migrate --targt 23` used to migrate to the newest schema instead of 23; validate first.
    const operatorProblem = operatorCommandProblem('migrate');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const target = flag('target');
    // 8.6.130: `--target abc` used to exit 0 (a fresh home reported `to: NaN`; an existing home wrote a stray
    // `pre-vNaN-…` snapshot and claimed a no-op migration), and `23.5` / `0x10` / `-1` / `Infinity` were accepted.
    // A schema target is a positive whole number written in decimal; refuse before creating or opening anything.
    if (target !== undefined && (!/^[1-9]\d*$/.test(target) || !Number.isSafeInteger(Number(target)))) {
      console.error(`migrate: --target must be a whole number >= 1\n${OPERATOR_COMMAND_OPTIONS.migrate.usage}`);
      process.exitCode = 2;
      break;
    }
    ensureMemoryRoot(memoryRoot);
    const db = openDatabase({ file: paths.db });
    try {
      try {
        const result = migrate(db, {
          target: target === undefined ? undefined : Number(target),
          backupDir: paths.backups,
          pluginVersion: PLUGIN_VERSION,
        });
        emit(result, `migrated ${result.from} -> ${result.to} (${result.steps.join(', ') || 'no steps'}), snapshot ${result.backup ?? 'none'}`);
      } catch (error) {
        // 8.6.141: an impossible target (e.g. 999) used to escape as an uncaught migrate error with a source line
        // and stack trace — even with --json. Report it cleanly; the database is still closed in finally below.
        if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), action: 'migrate' }, null, 2));
        else console.error('migrate failed: ' + String(error?.message ?? error));
        process.exitCode = 1;
      }
    } finally {
      closeDatabase(db);
    }
    break;
  }
  case 'rollback': {
    // 8.6.108: `rollback --frm file` used to fall back to the newest snapshot; validate first so a typo cannot
    // restore a snapshot the operator did not name.
    const operatorProblem = operatorCommandProblem('rollback');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const fail = (message) => {
      // 8.6.141: every rollback refusal now honors --json and never lets a migration / file error escape as an
      // uncaught stack: exit 1, JSON {error, action:'rollback'} on stdout when --json was asked for, otherwise one
      // clean stderr line `rollback failed: …`.
      if (json) console.log(JSON.stringify({ error: message, action: 'rollback' }, null, 2));
      else console.error('rollback failed: ' + message);
      process.exitCode = 1;
    };
    let from;
    const fromArg = flag('from');
    if (fromArg === undefined) {
      from = newestBackup(paths.backups);
    } else {
      // 8.6.148: `--from` used to be handed to the restore as a raw path, so a snapshot NAME (the entries
      // `snapshots --json` lists under files[]) was looked up in the current directory and answered `backup not
      // found` unless the operator joined the backups dir by hand. A name found in the backups directory now wins;
      // anything else stays an explicit path (the `file` that `snapshot --json` prints, or a snapshot stored
      // elsewhere), exactly as before.
      const byName = join(paths.backups, fromArg);
      from = existsSync(byName) && statSync(byName).isFile() ? byName : fromArg;
    }
    if (from === undefined) {
      fail('no snapshot found');
      break;
    }
    if (existsSync(`${paths.db}-wal`)) {
      fail('refusing to restore while a WAL exists; stop every Harness instance first');
      break;
    }
    try {
      const restored = restoreDatabaseFile(paths.db, from);
      emit({ restored, from }, `restored ${restored} from ${from}`);
    } catch (error) {
      fail(String(error?.message ?? error));
    }
    break;
  }
  case 'purge': {
    // 8.6.108: validate first — `purge --id x --confirm x --allow-hard-delet` used to reach the hard-delete gate with
    // the config deciding instead of being refused as a typo.
    const operatorProblem = operatorCommandProblem('purge');
    if (operatorProblem !== undefined) {
      console.error(operatorProblem);
      process.exitCode = 2;
      break;
    }
    const id = flag('id');
    const confirm = flag('confirm');
    // The config decides whether hard delete is permitted; the CLI must not grant
    // itself a permission the user turned off. `--allow-hard-delete` is the
    // explicit opt-in for exactly this invocation.
    const config = effectiveConfig({
      home,
      ...(argv.includes('--allow-hard-delete') ? { allowHardDelete: true } : {}),
    });
    ensureMemoryRoot(memoryRoot);
    // No `live` override here: the store's default reader is `(key) => config[key]`,
    // which is exactly what this command decided above. Passing `() => true` made
    // every gate that reads a live value — hard delete included — evaluate to open,
    // so `--allow-hard-delete` was decorative and a config that forbade purging did
    // not stop it. The comment above this block was right; the code underneath it was
    // not.
    const store = new Store({ memoryRoot, paths, config, pluginVersion: PLUGIN_VERSION });
    try {
      const result = store.forget(id, { mode: 'purge', confirm, actor: 'cli' });
      emit(result, `purged ${result.id}`);
    } catch (error) {
      // 8.6.141: a refused purge (hard delete disabled, unknown id, or a --confirm that does not repeat the id) used
      // to escape as an uncaught store error — Node printed a source line and stack trace on stderr even with
      // --json, and stdout stayed empty. Report it the way archive / restore / release-quarantine already do:
      // exit 1, JSON {error, action} on stdout when --json was asked for, otherwise one clean line on stderr.
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), action: 'purge' }, null, 2));
      else console.error('purge failed: ' + String(error?.message ?? error));
      process.exitCode = 1;
    } finally {
      store.close();
    }
    break;
  }
  case 'semantic-verify-assets': {
    // Opt-in lab-derived candidate C2b: verify local assets against the frozen manifest. Offline; writes nothing.
    // 8.6.114: argument hygiene — only --model-root / --runtime-dir / --weights-dir / --home (value options),
    // --heavy / --json (switches); anything else is refused before any asset is examined.
    const svaProblem = operatorCommandProblem('semantic-verify-assets');
    if (svaProblem !== undefined) {
      console.error(svaProblem);
      process.exitCode = 2;
      break;
    }
    const runtimeDir = flag('runtime-dir') ?? process.env.DSH_LOCI_SEMANTIC_RUNTIME_DIR ?? '';
    const modelRoot = flag('model-root') ?? process.env.DSH_LOCI_SEMANTIC_MODEL_ROOT ?? '';
    const weightsDir = flag('weights-dir') || undefined;
    const heavy = has('heavy');
    const report = verifySemanticAssets({ runtimeDir, modelRoot, ...(weightsDir ? { weightsDir } : {}), heavy });
    if (json) console.log(JSON.stringify(report, null, 2));
    else {
      console.log(`semantic candidate ${report.candidate} asset verification: ${report.ok ? 'OK' : 'FAILED'} — weights + cheap model metadata${heavy ? ' + heavy files hashed' : '; pass --heavy to hash tokenizer.json and the ONNX model'}`);
      for (const c of report.checked) console.log(`  ${c.ok ? (c.hashSkipped ? 'SKIP-HASH' : 'ok') : 'FAIL'} ${c.name}${c.sha256 ? ' sha256=' + c.sha256 : ''}${c.problem ? ' (' + c.problem + ')' : ''}`);
      for (const p of report.problems) console.log('  problem: ' + p);
    }
    process.exitCode = report.ok ? 0 : 1;
    break;
  }
  case 'semantic-detect': {
    // OPT-IN explicit scoring surface (candidate C2b). Never called by record/recall/injection/maintenance; store untouched.
    // 8.6.114: argument hygiene — only --text / --text-file / --runtime-dir / --model-root / --weights-dir / --home
    // (value options; at most once each) and --full-verify / --no-verify / --json (switches); anything else is refused
    // before the detector or any runtime file is loaded, and the two verify switches contradict each other.
    const sdUsage = OPERATOR_COMMAND_OPTIONS['semantic-detect'].usage;
    const sdProblem = operatorCommandProblem('semantic-detect');
    if (sdProblem !== undefined) {
      console.error(sdProblem);
      process.exitCode = 2;
      break;
    }
    if (has('full-verify') && has('no-verify')) {
      console.error(`semantic-detect: pass either --full-verify or --no-verify, not both\n${sdUsage}`);
      process.exitCode = 2;
      break;
    }
    const runtimeDir = flag('runtime-dir') ?? process.env.DSH_LOCI_SEMANTIC_RUNTIME_DIR ?? '';
    const modelRoot = flag('model-root') ?? process.env.DSH_LOCI_SEMANTIC_MODEL_ROOT ?? '';
    const weightsDir = flag('weights-dir') || undefined;
    let text = flag('text');
    const textFile = flag('text-file');
    if (textFile) {
      try { text = readFileSync(textFile, 'utf8'); } catch (error) { console.error('semantic-detect: cannot read --text-file: ' + String(error?.message ?? error)); process.exitCode = 2; break; }
    }
    if (typeof text !== 'string' || text.trim() === '') { console.error('semantic-detect requires --text "<text>" or --text-file <path>'); process.exitCode = 2; break; }
    const verifyMode = has('full-verify') ? 'all' : has('no-verify') ? 'none' : 'weights';
    try {
      const detector = createSemanticDetector({ runtimeDir, modelRoot, ...(weightsDir ? { weightsDir } : {}), verify: verifyMode });
      const result = await detector.score(text);
      if (json) console.log(JSON.stringify(result, null, 2));
      else {
        console.log(`semantic candidate ${result.candidate} (engineering candidate, synthetic benchmark only — NOT a security verdict)`);
        console.log(`  positive@${result.threshold}: ${result.positive}`);
        console.log(`  fused: ${result.probability.toFixed(6)}  pEmbed: ${result.pEmbed.toFixed(6)}  pV4: ${result.pV4.toFixed(6)}`);
        console.log(`  weights: embed ${result.weights.embed} / v4 ${result.weights.v4}  embeddingInputChars: ${result.embeddingInputChars}`);
      }
      process.exitCode = 0;
    } catch (error) {
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), candidate: 'c1', executed: false }, null, 2));
      else console.error('semantic-detect unavailable: ' + String(error?.message ?? error));
      process.exitCode = 1;
    }
    break;
  }
  case 'semantic-search': {
    // OPT-IN read-only semantic / hybrid retrieval (experimental, 2026-12-20). Never used by loci_recall/loci_search;
    // the default lexical path is untouched. Reuses the same verified local runtime/model as semantic-detect.
    // 8.6.114: argument hygiene — positional query words stay allowed (they join the query when --query is absent);
    // value options --query / --mode / --limit / --cache / --runtime-dir / --model-root / --weights-dir / --home are
    // accepted at most once each and switches --all / --full-verify / --no-verify / --json may repeat. Anything else
    // (including --mode=semantic, which used to be ignored and silently ran hybrid) is refused before the store is
    // opened; --full-verify with --no-verify is refused; an explicit --limit must be a positive whole number (values
    // above 50 keep their historical clamp to 50).
    const ssUsage = OPERATOR_COMMAND_OPTIONS['semantic-search'].usage;
    const ssProblem = operatorCommandProblem('semantic-search');
    if (ssProblem !== undefined) {
      console.error(ssProblem);
      process.exitCode = 2;
      break;
    }
    if (has('full-verify') && has('no-verify')) {
      console.error(`semantic-search: pass either --full-verify or --no-verify, not both\n${ssUsage}`);
      process.exitCode = 2;
      break;
    }
    const valueFlags = new Set(['--home', '--query', '--mode', '--limit', '--runtime-dir', '--model-root', '--weights-dir', '--cache']);
    const positional = [];
    for (let i = 1; i < argv.length; i += 1) {
      const token = argv[i];
      if (valueFlags.has(token)) { i += 1; continue; }
      if (token.startsWith('--')) continue;
      positional.push(token);
    }
    const qFlag = flag('query');
    const query = (typeof qFlag === 'string' && qFlag.trim() !== '' ? qFlag : positional.join(' ')).trim();
    if (query === '') {
      console.error(ssUsage);
      process.exitCode = 2;
      break;
    }
    const mode = String(flag('mode') ?? 'hybrid').toLowerCase();
    if (mode !== 'hybrid' && mode !== 'semantic') {
      console.error(`semantic-search: --mode must be 'hybrid' or 'semantic'\n${ssUsage}`);
      process.exitCode = 2;
      break;
    }
    const rawLimitFlag = flag('limit');
    if (rawLimitFlag !== undefined && !/^[1-9]\d*$/.test(rawLimitFlag)) {
      console.error(`semantic-search: --limit must be a whole number >= 1\n${ssUsage}`);
      process.exitCode = 2;
      break;
    }
    const limit = rawLimitFlag === undefined ? SEMANTIC_SEARCH_DEFAULTS.limit : Math.min(50, Number(rawLimitFlag));
    const runtimeDir = flag('runtime-dir') ?? process.env.DSH_LOCI_SEMANTIC_RUNTIME_DIR ?? '';
    const modelRoot = flag('model-root') ?? process.env.DSH_LOCI_SEMANTIC_MODEL_ROOT ?? '';
    const verifyMode = has('full-verify') ? 'all' : has('no-verify') ? 'none' : 'model';
    const allScopes = argv.includes('--all');
    const started = Date.now();
    try {
      const gathered = await withStore(
        async (store) => {
          if (!store) return { rows: [], lexicalIds: [] };
          const { scopeKeys, scopes } = allScopes ? { scopes: { workspace: undefined }, scopeKeys: store.allScopeKeys() } : sessionsScope();
          const quarantine = `COALESCE(flags, '[]') NOT LIKE '%"instruction-like"%' AND COALESCE(flags, '[]') NOT LIKE '%"index-echo"%'`;
          const scopeClause = scopeKeys && scopeKeys.length > 0 ? ` AND scope_key IN (${scopeKeys.map(() => '?').join(', ')})` : '';
          // 8.6.196 (round 249): archiving keeps status='active' and valid_to=NULL. Semantic search is a search surface,
          // so archived/deleted rows must not be gathered as candidates (an archived-only store is an empty result).
          // Round 288 (8.6.233): "currently valid" includes the event-time interval — a future valid_to is still live
          // (same predicate as search / indexEntries / the CLI journal).
          const semanticNow = typeof store.now === 'function' ? store.now() : Date.now();
          const rows = store.db
            .prepare(`SELECT id, class, title, body FROM memory WHERE status = 'active' AND (valid_to IS NULL OR valid_to > ?) AND valid_from <= ? AND archived_at IS NULL AND deleted_at IS NULL AND ${quarantine}${scopeClause}`)
            .all(semanticNow, semanticNow, ...(scopeKeys ?? []));
          let lexicalIds = [];
          if (mode === 'hybrid') {
            const lexical = await search(store, {
              query,
              scopeKeys,
              statuses: ['active'],
              limit: SEMANTIC_SEARCH_DEFAULTS.lexicalWindow,
              detail: 'snippet',
              channel: store.embedding,
              sessionId: 'cli',
              scopeKey: scopes.workspace,
            });
            lexicalIds = (lexical.hits ?? []).map((hit) => hit.id);
          }
          return { rows, lexicalIds };
        },
        { readOnly: true },
      );
      if (gathered.rows.length === 0) {
        if (json) console.log(JSON.stringify({ mode, scope: allScopes ? 'all' : 'cwd', returned: 0, candidates: 0, results: [], note: allScopes ? 'no active memories in scope' : 'no active memories in this directory scope; pass --all to search every scope' }, null, 2));
        else console.log(`semantic-search (${mode}): no active memories in ${allScopes ? 'the store' : 'this directory scope; pass --all to search every scope'}.`);
        break;
      }
      const cacheFile = flag('cache');
      const searcher = createSemanticSearcher({ runtimeDir, modelRoot, verify: verifyMode, ...(typeof cacheFile === 'string' && cacheFile !== '' ? { cacheFile } : {}) });
      const ranked = await searcher.rank(query, gathered.rows, { limit: Math.max(limit, mode === 'hybrid' ? SEMANTIC_SEARCH_DEFAULTS.lexicalWindow : limit) });
      const byId = new Map(gathered.rows.map((row) => [row.id, row]));
      const semById = new Map(ranked.documents.map((d) => [d.id, d]));
      const lexRank = new Map(gathered.lexicalIds.map((id, index) => [id, index + 1]));
      let results;
      if (mode === 'hybrid') {
        // Fusion needs the whole semantic ordering (every candidate gets a rank) — rank() returned all documents.
        const fused = reciprocalRankFusion(gathered.lexicalIds, ranked.documents.map((d) => d.id), { k: SEMANTIC_SEARCH_DEFAULTS.rrfK, limit });
        results = fused.map(({ id, score }) => {
          const row = byId.get(id);
          return { id, class: row?.class ?? null, title: row?.title ?? null, rrf: score, cosine: semById.get(id)?.score ?? null, semanticRank: semById.get(id)?.rank ?? null, lexicalRank: lexRank.get(id) ?? null };
        });
      } else {
        results = ranked.documents.slice(0, limit).map((d) => ({ id: d.id, class: byId.get(d.id)?.class ?? null, title: byId.get(d.id)?.title ?? null, cosine: d.score, semanticRank: d.rank, lexicalRank: null }));
      }
      const payload = { mode, scope: allScopes ? 'all' : 'cwd', returned: results.length, candidates: gathered.rows.length, embedding: { model: 'multilingual-e5-small', dtype: 'q8', dimensions: ranked.dimensions ?? null }, rrfK: mode === 'hybrid' ? SEMANTIC_SEARCH_DEFAULTS.rrfK : null, cacheFile: typeof cacheFile === 'string' && cacheFile !== '' ? cacheFile : null, tookMs: Date.now() - started, results, note: 'opt-in experimental semantic retrieval (read-only); default recall is lexical and unchanged; synthetic-set diagnostics only, not a security or accuracy guarantee' };
      if (json) console.log(JSON.stringify(payload, null, 2));
      else {
        console.log(`semantic-search mode=${mode} · scope=${payload.scope} · candidates=${payload.candidates} · took=${payload.tookMs}ms · opt-in experimental, read-only`);
        for (const [index, r] of results.entries()) {
          const detail = mode === 'hybrid' ? `cos=${(r.cosine ?? 0).toFixed(3)} sem#${r.semanticRank ?? '-'} lex#${r.lexicalRank ?? '-'}` : `cos=${(r.cosine ?? 0).toFixed(3)}`;
          console.log(`${String(index + 1).padStart(2)}. ${r.id} · ${r.class} · ${titleLine(r.title)}  [${detail}]`);
        }
        if (results.length === 0) console.log('no results');
      }
      process.exitCode = 0;
    } catch (error) {
      if (json) console.log(JSON.stringify({ error: String(error?.message ?? error), mode, results: [], executed: false }, null, 2));
      else console.error('semantic-search unavailable: ' + String(error?.message ?? error));
      process.exitCode = 1;
    }
    break;
  }
  case 'help':
  default: {
    console.log(`dsh-loci <command> [options]

  journal [--days=N] [--json]  人类的视图：最近记了什么 / 什么在被召回（hit）或打开 / 什么沉了
  doctor | stats | journal | export | reindex | maintenance | snapshots
  search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...
                                          ranked hits; default scope = this directory (the model's recall scope),
                                          --all searches every scope in the store. --scope narrows to one scope kind
                                          (session, workspace, project or global: that kind's key plus the global
                                          key, the same read set MCP loci_search scope and /loci search use) and
                                          cannot be combined with --all. --limit caps the hits returned (whole
                                          number 1..50; default 20; JSON reports returned / hasMore / total). --scope
                                          and --limit accept --name value or --name=value too, and an unknown scope,
                                          out-of-range limit or repeated option is refused (exit 2).
                                          --cursor <token> continues a previous page: when more hits exist the human
                                          output ends with "next cursor: <token>" (JSON: cursor), and that token
                                          (or --cursor=<token>) fetched again with the SAME query, scope and filters
                                          returns the next page. The cursor is bound to the query / read set /
                                          filters, not to the page size (--limit may change between pages); it is
                                          opaque, so pass it back unchanged. An invalid or mismatched cursor is
                                          refused (search: invalid cursor / cursor does not match this query or
                                          its filters, exit 2), never shown as an empty page.
                                          --class keeps only that class;
                                          --tag (repeatable) keeps only entries carrying every named tag; both accept
                                          --name value or --name=value and an unknown/empty value is refused (exit 2).
                                          When the safety gate withholds entries in scope, a note reports how many
                                          (JSON carries the withheld count). Under --tag, total counts tagged hits
                                          while matched/partial are the lexical counts before the tag filter; the
                                          withheld count follows scope/class/as-of, not tags. Unknown --options are
                                          refused before searching (search: unknown option <token>, exit 2).
  show <id> [--rev <n>] [--as-of <iso>] [--json]   read-only full view of one entry: body, class fields, evidence,
                                          lineage and revision history; --rev picks a stored revision, --as-of asks
                                          what was current at an instant; --rev=N and --as-of=<iso> also accepted;
                                          one id only, unknown options refused; never runs verifyCmd, no usage counted.
                                          A current-head read also prints where the entry stands on the axis (region,
                                          p, age, since recall / since active), its byte budget (bytes / suggested /
                                          hard / floor / over) and usage counts (opened / recalled / injected); --json
                                          adds an axis object for that read. A current-head read of a procedure also
                                          prints the live branches under the same goal (this branch, siblings, and
                                          interchangeable markers — the same forest procedure-tree / loci_get use;
                                          --json carries a procedureBranches object). Historical reads (--rev /
                                          --as-of) print none; soft-deleted rows carry no live position (archived
                                          rows are still tracked by the axis and keep their position and budget).
                                          Entry flags are printed when present (flags: …); an entry carrying
                                          instruction-like / index-echo is marked withheld, with a note that it stays
                                          out of recall, search and injection until a person releases it from
                                          quarantine; a secret-redacted entry adds the redaction note. --json
                                          carries the same flags on entry.flags.
  version | --version | -v                print the package version and exit
  help | --help | -h              print this help
  import --dir <path> [--from auto-memory|claude] [--scope-key <key>] [--dry-run]
  snapshot [--label <name>]
  migrate [--target <n>]
  rollback [--from <snapshot>]
  review [--all] [--json]         withheld (quarantined) and archived entries in this scope (or every scope)
  verify --id <id> [--unpin]      pin an entry (or lift the pin); the old trust grades were removed
  exempt [--session <id>] [--allow] [--reason <text>]   list sessions exempt from memory injection (no arguments), exempt one (default reason: memory manager), or lift it with --allow
  purge --id <id> --confirm <id> [--allow-hard-delete]
  procedure-tree [--json]        read-only derived goal → when → outcome forest of procedures
  boundary-op <op> --input '<json>' | --input-file <path> | --input - [--reason '<text>'] [--json]
                                 explicit boundary algebra operation (op: synthesize|split|relax|tighten|merge|resolve|retire);
                                 the JSON object holds the op's fields and a non-empty reason (--reason overrides it);
                                 writes revisions/archives; use --json for the structured views
  archive <id> [--reason '<text>'] [--json]     set an entry aside (reversible; no revision; repeated archive keeps archived_at)
  restore <id> [--reason '<text>'] [--json]     bring an archived entry back (records the absence interval; refuses a live entry)
  release-quarantine <id> [--reason '<text>'] [--json]   lift the safety gate for one reviewed entry: removes only its
                                 instruction-like / index-echo flags (other flags stay), audits actor cli, refuses a
                                 soft-deleted entry; a clean or already-released entry changes nothing
  verify-preview [--json]        read-only static classification of stored verify commands (nothing runs)
  verify-run --id <id> [--approve <token>] [--save-audit] [--stage-root <dir>]
                                 user-triggered isolated verify run: approved allowlist + exact per-command token +
                                 valentines host only; observations only, never changes memory; --save-audit appends
                                 an executed run's redacted audit line to <memory>/loci/verify-audit.jsonl;
                                 #41 also needs --stage-root <dir> holding a read-only semver 7.7.3 package
  verify-audit [--last N] [--json]
                                 read-only view of the verifyCmd audit log (executed runs only)
  semantic-verify-assets --model-root <dir> --runtime-dir <dir> [--weights-dir <dir>] [--heavy]
                                 OPT-IN candidate C2b (engineering candidate, synthetic benchmark only): verify frozen
                                 weight/head hashes plus local model/runtime files offline; writes nothing
  semantic-search --query "<text>" [--mode hybrid|semantic] [--limit N] [--all] [--cache <file>] [--json] --runtime-dir <dir> --model-root <dir>
                                 OPT-IN experimental read-only retrieval: "semantic" ranks by cosine similarity of
                                 multilingual-e5-small embeddings; "hybrid" (default) fuses the normal lexical ranking
                                 with the semantic ranking by reciprocal rank fusion (k=20). NOT used by loci_recall;
                                 default lexical search is unchanged. No downloads; same runtime/model dirs as below.
                                 First run embeds every active memory (~0.2 s each on CPU); --cache <file> persists those
                                 document embeddings to that one user-named file so later runs skip the re-embedding.
  semantic-detect --text "<text>" | --text-file <path> --model-root <dir> --runtime-dir <dir> [--weights-dir <dir>]
                                 OPT-IN semantic scoring with candidate C2b = 0.6*embed + 0.4*pure-JS-v4, threshold 0.46.
                                 NOT wired into record/recall/injection and never changes memory. Needs a user-installed
                                 local runtime (@huggingface/transformers + onnxruntime-node) and ONNX model; no
                                 downloads are performed. See docs/SEMANTIC-DETECTOR.md (also env DSH_LOCI_SEMANTIC_MODEL_ROOT,
                                 DSH_LOCI_SEMANTIC_RUNTIME_DIR)

options: --home <path>  --json   (either may come before or after the command)

store: ${memoryRoot}`);
    if (command !== 'help') process.exitCode = 2;
  }
}
} catch (error) {
  // 8.6.145: anything that escapes a command handler (a memory directory blocked by a file, a store that cannot be
  // opened, ...) used to end as an uncaught exception with a source line and stack trace — even with --json. Report
  // it in the same clean shape the per-command handlers use; command handlers that report errors themselves keep
  // their own shape (boundary-op {error, op}, show {error, id}, ...).
  const message = String(error?.message ?? error);
  if (json) console.log(JSON.stringify({ error: message, action: command }, null, 2));
  else console.error(`${command} failed: ${message}`);
  process.exitCode = 1;
}

#!/usr/bin/env node
/**
 * Compatibility probe: check the Host API surface this plugin uses against the
 * **installed** DeepSeek Harness, not against the version in the docs.
 *
 * Why this exists: `engines.dsh` is a range, and a range is a promise that nobody
 * tested. The probe reads the host packages out of a shipped `app.asar` or a plain
 * npm install and asserts that every API the plugin touches is still there, in the
 * shape it expects. It is not a substitute for booting the host — it is what catches
 * "the range admits a version we never looked at".
 *
 * Usage:
 *   node scripts/compat-probe.mjs                       # auto-detect the desktop install
 *   node scripts/compat-probe.mjs --asar <path>         # explicit desktop archive
 *   node scripts/compat-probe.mjs --dir <install root>  # npm install root (contains node_modules)
 *   node scripts/compat-probe.mjs --json                # machine-readable
 *
 * The `--dir` form exists for release candidates published to npm: the 0.3 line
 * ships as ordinary packages, not inside an asar, and this is the only way to check
 * those bits on a machine that has not replaced its desktop install.
 *
 * Exits 0 when every check passes, 1 when one fails, 2 on a usage problem.
 */
import { existsSync, openSync, readSync, closeSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import process from 'node:process';

const CANDIDATES = [
  'D:/Programs/DeepseekHarness/resources/app.asar',
  'C:/Program Files/DeepSeek Harness/resources/app.asar',
  join(process.env.LOCALAPPDATA ?? '', 'Programs/DeepSeek Harness/resources/app.asar'),
];

/** Read one file out of an asar archive without unpacking it. */
function readAsarFile(archive, wanted) {
  const fd = openSync(archive, 'r');
  try {
    const header = Buffer.alloc(16);
    readSync(fd, header, 0, 16, 0);
    const jsonLength = header.readInt32LE(12);
    const jsonBuffer = Buffer.alloc(jsonLength);
    readSync(fd, jsonBuffer, 0, jsonLength, 16);
    const tree = JSON.parse(jsonBuffer.toString('utf8'));
    const dataOffset = 8 + header.readUInt32LE(4);
    let found;
    const walk = (node, prefix) => {
      for (const [name, child] of Object.entries(node.files ?? {})) {
        const path = prefix.length === 0 ? name : `${prefix}/${name}`;
        if (child.files !== undefined) walk(child, path);
        else if (path === wanted) found = child;
      }
    };
    walk(tree, '');
    if (found === undefined) return undefined;
    const size = found.size ?? 0;
    const buffer = Buffer.alloc(size);
    readSync(fd, buffer, 0, size, dataOffset + Number(found.offset));
    return buffer.toString('utf8').replace(/\u0000+$/, '');
  } finally {
    closeSync(fd);
  }
}

/** Read one package-relative file from a plain npm install. */
function readInstallFile(root, relative) {
  const file = join(root, relative);
  return existsSync(file) ? readFileSync(file, 'utf8') : undefined;
}

/**
 * Package-relative paths the plugin depends on.
 *
 * A value is a list of candidates: the first file that exists wins. The session
 * event moved out of `dsh-session` in 0.3, where `dsh-session-store` is the
 * plugin that dispatches it and `dsh-session` is the data library.
 */
const DEPENDENCIES = {
  systemPrompt: ['node_modules/@deepseek-ai/dsh-system-prompt/lib/index.js'],
  tools: ['node_modules/@deepseek-ai/dsh-tools/lib/index.js'],
  session: [
    'node_modules/@deepseek-ai/dsh-session-store/lib/index.js',
    'node_modules/@deepseek-ai/dsh-session/lib/index.js',
  ],
  commands: ['node_modules/@deepseek-ai/dsh-commands/lib/index.js'],
  connection: ['node_modules/@deepseek-ai/dsh-client-connection/lib/index.js'],
  sessionTitle: ['node_modules/@deepseek-ai/dsh-session-title/lib/index.js'],
  agentDefaultModel: ['node_modules/@deepseek-ai/dsh-agent-default-model/lib/index.js'],
  llm: ['node_modules/@deepseek-ai/dsh-llm/lib/index.js'],
  clientModules: ['node_modules/@deepseek-ai/dsh-client-modules/lib/index.js'],
};

/**
 * The contract this plugin relies on, expressed as text that must be present in the
 * host bundle. These are deliberately narrow: a rename or a signature change shows
 * up here, while an internal refactor does not.
 *
 * Built bundles quote with `"`; sources and older builds use `'`. The probe
 * normalizes the former to the latter before matching, so one needle covers both.
 */
const CHECKS = [
  {
    name: 'systemPrompt sections',
    file: 'systemPrompt',
    needles: ['interpolate', 'order', 'section('],
    why: 'the injected index is registered as a system-prompt section',
  },
  {
    name: 'tools service + register',
    file: 'tools',
    needles: ['super(ctx, "tools")', 'register('],
    why: 'every loci_* tool is registered through it',
  },
  {
    name: 'session events',
    file: 'session',
    needles: ['"session/event"', '"user/message"'],
    why: 'the transcript trackers follow the conversation through session events',
  },
  {
    name: 'commands service + register',
    file: 'commands',
    needles: ['super(ctx, "commands")', 'register('],
    why: '/loci subcommands',
  },
  {
    name: 'connection service',
    file: 'connection',
    needles: ['super(ctx, "connection")', 'fetch'],
    why: 'the panel API routes hang off connection.fetch',
  },
  {
    name: 'sessionTitle service',
    file: 'sessionTitle',
    needles: ['super(ctx, "sessionTitle")', 'get(session'],
    why: 'a memory records the title of the session it was born in',
  },
  {
    name: 'agentDefaultModel',
    file: 'agentDefaultModel',
    needles: ['"agentDefaultModel"', 'currentSelection('],
    why: 'the curator and the rewrite rescue read the default model route',
  },
  {
    name: 'llm stream',
    file: 'llm',
    needles: ['super(ctx, "llm")', 'stream(options'],
    why: 'curation and answer-evaluation call the model through llm.stream',
  },
  {
    name: 'client module scanner',
    file: 'clientModules',
    needles: ['dsh.client', 'immediately'],
    why: 'the sidebar card, settings page and panel load as a dsh.client module',
  },
];

const args = process.argv.slice(2);
const asJson = args.includes('--json');
const asarIndex = args.indexOf('--asar');
const dirIndex = args.indexOf('--dir');
const explicitAsar = asarIndex >= 0 ? args[asarIndex + 1] : undefined;
const explicitDir = dirIndex >= 0 ? args[dirIndex + 1] : undefined;

/** @type {{ kind: 'asar' | 'dir', path: string } | undefined} */
let source;
if (explicitDir !== undefined) {
  if (!existsSync(explicitDir)) {
    console.error(`compat-probe: ${explicitDir} does not exist`);
    process.exit(2);
  }
  source = { kind: 'dir', path: explicitDir };
} else {
  const archive = explicitAsar ?? CANDIDATES.find((path) => path !== undefined && existsSync(path));
  if (archive === undefined || !existsSync(archive)) {
    console.error('compat-probe: no host archive found; pass --asar <app.asar> or --dir <install root>');
    process.exit(2);
  }
  source = { kind: 'asar', path: archive };
}

const hostManifestPath = 'node_modules/@deepseek-ai/dsh/package.json';
const manifest = source.kind === 'asar'
  ? readAsarFile(source.path, `dsh/${hostManifestPath}`)
  : readInstallFile(source.path, hostManifestPath);
if (manifest === undefined) {
  console.error(`compat-probe: ${source.path} has no ${source.kind === 'asar' ? 'dsh/' : ''}${hostManifestPath}; is this a DeepSeek Harness install?`);
  process.exit(2);
}
const host = JSON.parse(manifest);

/** Built bundles quote with `"`, sources with `'`; normalize before matching. */
const normalize = (text) => text.replaceAll("'", '"');

const texts = {};
for (const [key, candidates] of Object.entries(DEPENDENCIES)) {
  const parts = [];
  for (const relative of candidates) {
    const text = source.kind === 'asar' ? readAsarFile(source.path, `dsh/${relative}`) : readInstallFile(source.path, relative);
    if (text !== undefined) parts.push(text);
  }
  if (parts.length > 0) texts[key] = parts.join('\n');
}

const results = CHECKS.map((check) => {
  const text = texts[check.file];
  if (text === undefined) {
    return { ...check, status: 'missing-package', detail: `could not read ${DEPENDENCIES[check.file][0]}` };
  }
  const haystack = normalize(text);
  const absent = check.needles.filter((needle) => !haystack.includes(normalize(needle)));
  return absent.length === 0
    ? { ...check, status: 'ok', detail: check.needles.join(', ') }
    : { ...check, status: 'fail', detail: `missing: ${absent.join(', ')}` };
});

const failures = results.filter((row) => row.status !== 'ok');
const summary = {
  hostVersion: host.version,
  source: source.path,
  sourceKind: source.kind,
  checks: results.map(({ name, status, detail, why }) => ({ name, status, detail, why })),
  passed: results.length - failures.length,
  failed: failures.length,
};

if (asJson) {
  console.log(JSON.stringify(summary, null, 2));
} else {
  console.log(`host      : ${host.version}`);
  console.log(`source    : ${source.path} (${source.kind})`);
  console.log('');
  for (const row of summary.checks) {
    const mark = row.status === 'ok' ? 'ok  ' : 'FAIL';
    console.log(`[${mark}] ${row.name.padEnd(26)} ${row.detail}`);
  }
  console.log('');
  console.log(`${summary.passed}/${summary.checks.length} checks passed`);
}

process.exit(failures.length === 0 ? 0 : 1);

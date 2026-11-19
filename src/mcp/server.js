#!/usr/bin/env node
/**
 * Optional MCP facade over the same store.
 *
 * Design constraints, in order:
 * 1. The native plugin is the first-class citizen; this process is a *reader*
 *    by default so exposing memory to another agent cannot silently rewrite it.
 * 2. It opens the same SQLite file read-only, so a Harness running beside it is
 *    never blocked and this process never migrates, writes audit lines, or
 *    repairs anything.
 * 3. Write mode (`--allow-write`) still refuses `status` escalation and purge:
 *    an external agent may propose a candidate, never certify one.
 *
 * Transport: JSON-RPC 2.0 over stdio (MCP `2024-11-05`), one JSON object per line.
 * Usage: node src/mcp/server.js [--home <path>] [--allow-write]
 */
import { createInterface } from 'node:readline';
import { loadStoreConfig, openFacadeStore } from './store-facade.js';
import { readScopeKeys, resolveScopes } from '../host/scope.js';

const argv = process.argv.slice(2);
const flagValue = (name) => {
  const index = argv.indexOf(`--${name}`);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value === undefined || value.startsWith('--') ? '' : value;
};
const allowWrite = argv.includes('--allow-write');
const home = flagValue('home');
const cwdFlag = flagValue('cwd');
const sessionFlag = flagValue('session');
// Without an explicit scope the facade reads nothing. A stdio MCP server is
// configured once and then used by every agent that mounts it, so "all scopes"
// would hand one project's memory to another project's agent. The default is
// therefore the working directory the server was started in — an explicit
// `--cwd` (or `--session`) widens it deliberately.
const scopes = resolveScopes({
  home,
  cwd: cwdFlag === undefined || cwdFlag === '' ? process.cwd() : cwdFlag,
  sessionId: sessionFlag === '' || sessionFlag === undefined ? undefined : sessionFlag,
});

const { store, paths } = openFacadeStore({ home, readOnly: !allowWrite });

/** Who is calling, as of the `initialize` handshake. Replaced per connection. */
let mcpClient = { key: 'unnamed-mcp-client@unknown', label: 'unnamed MCP client' };

const TOOLS = [
  {
    name: 'loci_search',
    description:
      'Search the user\'s long-term memory (verified facts, conventions, decisions, lessons). Hybrid lexical + entity retrieval; returns total and a cursor.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        limit: { type: 'integer', minimum: 1, maximum: 50 },
        cursor: { type: 'string' },
        detail: { type: 'string', enum: ['snippet', 'overview', 'full'] },
        scope: { type: 'string', enum: ['session', 'workspace', 'project', 'global'] },
      },
      required: ['query'],
    },
  },
  {
    name: 'loci_get',
    description: 'Read one memory in full by id, with its revision history and evidence quote.',
    inputSchema: {
      type: 'object',
      properties: { id: { type: 'string' }, revision: { type: 'integer' } },
      required: ['id'],
    },
  },
  {
    name: 'loci_stats',
    description: 'Counts, injection budget use, and retrieval channel health.',
    inputSchema: { type: 'object', properties: {} },
  },
];

if (allowWrite) {
  TOOLS.push({
    name: 'loci_write',
    description:
      'Store a durable fact in the user\'s memory. It is usable immediately; the record carries which client wrote it, because an external client has no session to attest to. Never write secrets.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string' },
        body: { type: 'string' },
        kind: { type: 'string', enum: ['semantic', 'procedural', 'rule', 'episodic'] },
        scope: { type: 'string', enum: ['workspace', 'project', 'global'] },
        tags: { type: 'array', items: { type: 'string' } },
        entities: { type: 'array', items: { type: 'string' } },
      },
      required: ['title', 'body'],
    },
  });
}

/** Render a search result as text content. */
function renderSearch(result) {
  const lines = [`total=${result.total} returned=${result.returned} hasMore=${result.hasMore}${result.partial ? ' partial=true' : ''}`];
  for (const hit of result.hits) {
    lines.push(`${hit.id} · ${hit.kind} · ${hit.title}`);
    if (hit.snippet) lines.push(`  ${hit.snippet.replace(/\s+/g, ' ').slice(0, 240)}`);
  }
  if (result.hasMore) lines.push(`next cursor: ${result.cursor}`);
  return lines.join('\n');
}

/** The one scope a caller asked for, or undefined for the default read set. */
function requestedScope(args) {
  const value = args?.scope;
  return ['session', 'workspace', 'project', 'global'].includes(value) ? value : undefined;
}

/** The scope key that owns an id, so a read can be authorised against the read set. */
function readScopeOf(store, id) {
  const row = store.db.prepare('SELECT scope_key FROM memory WHERE id = ? LIMIT 1').get(id);
  return row?.scope_key ?? '';
}

/** Call one tool. */
async function callTool(name, args) {
  switch (name) {
    case 'loci_search': {
      const query = String(args?.query ?? '').trim();
      if (query.length === 0) throw new Error('query is required');
      const { search } = await import('../host/store/search.js');
      const scopeKeys = readScopeKeys(scopes, { scope: requestedScope(args) });
      const result = await search(store, {
        query,
        scopeKeys,
        statuses: ['verified'],
        limit: Math.max(1, Math.min(50, Number(args?.limit ?? 10))),
        cursor: typeof args?.cursor === 'string' ? args.cursor : undefined,
        detail: ['snippet', 'overview', 'full'].includes(args?.detail) ? args.detail : 'snippet',
      });
      return renderSearch(result);
    }
    case 'loci_get': {
      const id = String(args?.id ?? '');
      const entry = store.get(id, {
        revision: Number.isSafeInteger(args?.revision) ? args.revision : undefined,
        includeHistory: true,
      });
      // An id from another project is not readable through this facade.
      if (!readScopeKeys(scopes).includes(readScopeOf(store, id))) {
        throw new Error('that memory belongs to another scope; pass the matching --cwd when starting this server');
      }
      const lines = [`${entry.entry.id}@${entry.entry.revision} · ${entry.entry.kind} · ${entry.entry.status}`, entry.entry.title, '', entry.entry.body];
      const quote = entry.entry.evidence?.quote;
      if (typeof quote === 'string' && quote.length > 0) lines.push('', `evidence: “${quote}”`);
      if (entry.history.length > 1) lines.push('', `history: ${entry.history.length} revisions`);
      return lines.join('\n');
    }
    case 'loci_stats': {
      const stats = store.stats({ scopeKeys: readScopeKeys(scopes) });
      return [
        `entries: ${stats.heads} · revisions: ${stats.revisions} · pending: ${stats.pendingCandidates}`,
        `store: ${stats.memoryRoot}`,
        `last injection: ${stats.lastInjection === null ? 'none' : `${stats.lastInjection.bytes} bytes`}`,
      ].join('\n');
    }
    case 'loci_write': {
      if (!allowWrite) throw new Error('this server is read-only; start it with --allow-write to propose memories');
      // Never fall back to `scopeKeys[0]`. With no scope requested that is
      // `session:unknown` — a key every MCP server on the machine shares and no Host
      // session ever reads, so proposals pooled in a scope the user could not see in the
      // panel's review tab. A facade has no session, so the honest default is the
      // workspace it is serving.
      const requested = requestedScope(args);
      const writeScope = requested === undefined || requested === 'session' ? 'workspace' : requested;
      const scopeKey = readScopeKeys(scopes, { scope: writeScope, includeGlobal: false })[0] ?? scopes.workspace;
      // An external client is grounded by what it can attest to: which client called, and the claim itself. It has
      // no session and no preset, so the provenance chain says `unknown` rather than inventing a machine or an agent —
      // a guessed ancestor is worse than a missing one, because the path is meant to be trusted without descending.
      const client = String(args?.client ?? process.env.DSH_LOCI_MCP_CLIENT ?? 'external-mcp');
      const result = store.write({
        kind: ['semantic', 'procedural', 'rule', 'episodic'].includes(args?.kind) ? args.kind : 'semantic',
        scope: writeScope,
        scopeKey,
        scopeLabel: 'mcp',
        title: String(args?.title ?? ''),
        body: String(args?.body ?? ''),
        tags: Array.isArray(args?.tags) ? args.tags : [],
        entities: Array.isArray(args?.entities) ? args.entities : [],
        trustSource: 'tool',
        status: 'verified',
        flags: ['imported'],
        lineage: { derivesFrom: { kind: 'mcp', client } },
        // The leaf names the client, not a session it does not have.
        path: `unknown:/agent:dsh@unknown/workspace:${scopeKey}/client:${mcpClient.key}/`,
        nodeId: `client:${mcpClient.key}`,
      });
      return `stored ${result.entry.id} as ${result.entry.status} (via ${client})`;
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

/** Send one JSON-RPC message. */
function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });

rl.on('line', (line) => {
  const text = line.trim();
  if (text.length === 0) return;
  let request;
  try {
    request = JSON.parse(text);
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
    return;
  }
  const { id, method, params } = request;
  const isNotification = id === undefined || id === null;
  void (async () => {
    try {
      if (method === 'initialize') {
        // The client names itself during the handshake. It was being ignored, so every external write landed as
        // `session:unknown` — an author nobody could identify, which is the one thing a self-writing store must not
        // have. `clientInfo` is optional in the spec; a client that omits it is recorded as an unnamed MCP client.
        const info = params?.clientInfo ?? {};
        const name = typeof info.name === 'string' && info.name !== '' ? info.name : 'unnamed-mcp-client';
        const version = typeof info.version === 'string' && info.version !== '' ? info.version : 'unknown';
        mcpClient = { key: `${name}@${version}`, label: `${name} ${version} via MCP` };
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: { name: 'loci', version: '1.0.0' },
          },
        });
        return;
      }
      if (method === 'notifications/initialized' || method === 'shutdown' || method === 'exit') {
        if (method === 'exit') process.exit(0);
        if (!isNotification) send({ jsonrpc: '2.0', id, result: null });
        return;
      }
      if (method === 'ping') {
        send({ jsonrpc: '2.0', id, result: {} });
        return;
      }
      if (method === 'tools/list') {
        send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
        return;
      }
      if (method === 'tools/call') {
        const name = String(params?.name ?? '');
        const text = await callTool(name, params?.arguments ?? {});
        send({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: false } });
        return;
      }
      if (method === 'resources/list') {
        send({ jsonrpc: '2.0', id, result: { resources: [] } });
        return;
      }
      if (method === 'prompts/list') {
        send({ jsonrpc: '2.0', id, result: { prompts: [] } });
        return;
      }
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: `method not found: ${method}` } });
    } catch (error) {
      send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text: String(error?.message ?? error) }], isError: true },
      });
    }
  })();
});

rl.on('close', () => {
  store.close();
  process.exit(0);
});

process.stderr.write(`loci mcp: ${allowWrite ? 'write' : 'read-only'} facade · ${paths.db}\n`);

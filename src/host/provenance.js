/**
 * Where a memory comes from, as a place in a tree rather than a label.
 *
 * Every memory is born in a session; that session belongs to a workspace, run by an agent, on a device, used by a
 * person. The chain is not metadata — it is the semantics a reader uses to decide whether a memory applies here. A
 * note about the Hermes upgrade can be judged irrelevant to a GitHub question from its path alone, without reading the
 * body, which is what makes "recall is the boundary" work: nothing has to be hidden, because the path explains itself.
 *
 * ## Identity choices
 *
 * - **device** is keyed by a hardware-derived id, not the hostname. A hostname is a label a person can change, and a
 *   tree whose nodes move when someone renames a laptop is not a tree. On Windows this is `MachineGuid`, which survives
 *   renames and user changes and needs no elevation; other platforms fall back to their own stable id file, then to the
 *   hostname with a warning.
 * - **user** is a configured identifier rather than anything derived. It is the one node that must be the *same value*
 *   on two machines for them to be one tree, and no local hardware fact can supply that — the person decides it once.
 * - **agent** is the DSH agent preset that was active, which arrives asynchronously. A memory can be written before the
 *   selection event, so it records `unknown` and is corrected when the event arrives; a guessed agent is worse than a
 *   late one.
 *
 * @module dsh-loci/host/provenance
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { hostname, release } from 'node:os';
import { renderSafe } from './inject/sanitize.js';
import { outlineFragment } from './store/procedure-tree.js';

/** Node kinds, root first. The order is the shape of the tree, not a preference. */
export const NODE_KINDS = Object.freeze(['user', 'device', 'agent', 'workspace', 'session']);

/**
 * The kinds a *leaf* may have — that is, what asked for the memory to be written.
 *
 * A conversation is not the only author. An external MCP client writes with its own identity, and a person at a command
 * line writes with theirs, and both deserve to be named: the question "where did this memory come from, and should I
 * believe it?" has no answer if every non-conversational origin collapses into the same anonymous node.
 */
export const LEAF_KINDS = Object.freeze(['session', 'client', 'cli']);

/**
 * Strip a redundant `kind:` prefix from a key.
 *
 * Callers hand over whatever their layer calls this thing: `resolveScopes()` already returns `workspace:<hash>`, while
 * a caller may pass a bare hash. Prefixing either one naively produces `workspace:workspace:<hash>` — a node id that is
 * still unique but lies about its own shape, and would never match a subtree prefix computed from the other form.
 *
 * @param kind - node kind.
 * @param value - key, possibly already prefixed.
 */
function bareKey(kind, value) {
  const text = String(value ?? '');
  const prefix = `${kind}:`;
  return text.startsWith(prefix) ? text.slice(prefix.length) : text;
}

export const nodeId = (kind, key) => `${kind}:${bareKey(kind, key)}`;

/** Split a node id back into its kind and key. */
export function splitNodeId(id) {
  const at = String(id ?? '').indexOf(':');
  if (at <= 0) return { kind: null, key: String(id ?? '') };
  return { kind: id.slice(0, at), key: id.slice(at + 1) };
}

/**
 * A path is a list of node ids from the root to the leaf.
 *
 * Stored as `user:u/device:d/agent:a/workspace:w/session:s` so a subtree query is a prefix match. Every segment ends
 * with `/` in the stored form, which is what stops `session:s1/` from matching `session:s10/`.
 */
export const joinPath = (ids) => (ids.length === 0 ? '' : `${ids.join('/')}/`);

/** The prefix that matches a node and everything under it. */
export const subtreePrefix = (id) => `${id}/`;

/** Whether a path is inside a node's subtree (the node itself included). */
export function withinSubtree(path, id) {
  const value = String(path ?? '');
  const target = String(id ?? '');
  if (value === '' || target === '') return false;
  return value === subtreePrefix(target) || value.startsWith(subtreePrefix(target)) || value.split('/').includes(target);
}

/**
 * The device's stable identity.
 *
 * Read once and cached: the value cannot change while the process runs, and spawning a command per write would be both
 * slow and rude. A failure is not fatal — falling back to the hostname produces a usable tree that merely survives
 * renames less well, and the warning says so.
 *
 * @param options - `env` override for tests.
 * @returns `{id, label, aliases, source}`.
 */
let cachedDevice;
export function deviceIdentity(options = {}) {
  const env = options.env ?? process.env;
  if (cachedDevice !== undefined && options.env === undefined) return cachedDevice;

  const host = hostname();
  // The platform and its release, not just the machine's name. A problem that only reproduces on one platform at one
  // version is invisible to a tree that records only "DESKTOP-KFSCV8C".
  const platform = `${process.platform} ${release()}`;
  const aliases = [host, platform];

  // An explicit override wins everywhere: it is how a headless host with an unstable id is pinned, and how tests get a
  // deterministic answer.
  const override = typeof env.DSH_LOCI_DEVICE_ID === 'string' ? env.DSH_LOCI_DEVICE_ID.trim() : '';
  if (override !== '') {
    const result = { id: nodeId('device', override), label: host, aliases, source: 'override' };
    if (options.env === undefined) cachedDevice = result;
    return result;
  }

  const read = () => {
    if (process.platform === 'win32') {
      // MachineGuid: generated at install, unchanged by renaming the host or switching user, readable without admin.
      const output = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2000,
      });
      const match = /MachineGuid\s+REG_SZ\s+([0-9a-fA-F-]+)/.exec(output);
      return match === null ? null : match[1];
    }
    if (process.platform === 'linux') {
      const path = '/etc/machine-id';
      return existsSync(path) ? readFileSync(path, 'utf8').trim() : null;
    }
    return null;
  };

  let key = null;
  try {
    key = read();
  } catch {
    // A confined sandbox blocks process spawns; the fallback below still produces a working tree.
  }
  const result =
    typeof key === 'string' && key !== ''
      ? { id: nodeId('device', key), label: host, aliases, source: 'hardware' }
      : { id: nodeId('device', `host:${host}`), label: host, aliases, source: 'hostname' };
  if (options.env === undefined) cachedDevice = result;
  return result;
}

/** Forget the cached device identity. Tests only. */
export function resetDeviceIdentity() {
  cachedDevice = undefined;
}

/**
 * The person this store belongs to.
 *
 * Configured, not derived. It is the one node that has to hold the same value on two machines for them to be a single
 * tree, and no local fact can supply that. Unset means a local-only identity: honest about being unconfigured rather
 * than pretending to be a person.
 */
export function userIdentity(config = {}) {
  const uid = typeof config.userUid === 'string' ? config.userUid.trim() : '';
  if (uid === '') return { id: nodeId('user', 'local'), label: 'local', source: 'default' };
  return { id: nodeId('user', uid), label: typeof config.userName === 'string' && config.userName !== '' ? config.userName : uid, source: 'configured' };
}

/**
 * Resolve the full chain for a memory being written.
 *
 * Unknown links are marked `unknown:<kind>` rather than omitted, so the path always has the same depth and a reader can
 * tell "not recorded" from "recorded and unusual". A guessed link would be worse: the whole value of the path is that a
 * reader trusts it without descending into the memory.
 *
 * ## What each level actually names
 *
 * - **agent** is DeepSeek Harness itself, with its version — not the agent preset. A preset (`ptc`, `default`) is a
 *   configuration *inside* the harness: it changes how the turn is run, not what platform the memory was recorded on.
 *   The distinction matters because "this only happens on 0.2.2-rc.3" is a fact worth carrying, while "this only
 *   happens under ptc" is a fact about one person's settings.
 * - **device** carries the platform and OS version as aliases: some problems only reproduce on one platform at one
 *   version, and a machine name cannot tell you that.
 * - the **preset** is recorded on the session node, because it is a property of this conversation's run.
 *
 * @param input - `sessionId`, `sessionTitle`, `workspaceKey`, `workspaceLabel`, `agentPreset`, `agentVersion`,
 *   `devicePlatform`, `config`, `env`.
 * @returns `{chain, nodeId, path, links}` — `chain` is root-first.
 */
export function resolveChain(input = {}) {
  const config = input.config ?? {};
  const user = userIdentity(config);
  const device = deviceIdentity(input.env === undefined ? {} : { env: input.env });

  // The harness and its version, not a preset. A version is what makes "reproducible only here" answerable.
  const harnessVersion =
    typeof input.agentVersion === 'string' && input.agentVersion !== '' ? input.agentVersion : 'unknown';
  const agentId = nodeId('agent', `dsh@${harnessVersion}`);
  const preset = typeof input.agentPreset === 'string' && input.agentPreset !== '' ? input.agentPreset : 'unknown';
  const workspaceKey =
    typeof input.workspaceKey === 'string' && input.workspaceKey !== '' ? input.workspaceKey : 'unknown';

  // The leaf is whatever asked for this memory, and it is not always a conversation.
  //
  //   session:<id>        a DSH conversation, recorded by the model inside it
  //   client:<name>@<ver> an external MCP client, which has no session and no preset
  //   cli:<os user>       a person at a command line, importing or writing directly
  //
  // Naming the origin is not bookkeeping. A memory whose author cannot be identified cannot be judged: "is this mine, is
  // it another agent's, was it injected?" is the first question anyone asks of a store that writes to itself.
  const originInput = input.origin ?? {};
  const originKind = LEAF_KINDS.includes(originInput.kind) ? originInput.kind : 'session';
  const originKey =
    typeof originInput.key === 'string' && originInput.key !== ''
      ? originInput.key
      : typeof input.sessionId === 'string' && input.sessionId !== ''
        ? input.sessionId
        : 'unknown';

  // Platform and OS version travel with the device: a bug that only reproduces on win32 10.0.22631 is invisible to a
  // tree that records only a hostname. `deviceIdentity` already carries them; a caller may add one more.
  const deviceAliases = [...(device.aliases ?? [])];
  if (typeof input.devicePlatform === 'string' && input.devicePlatform !== '') deviceAliases.push(input.devicePlatform);

  // A sub-agent's session hangs off the conversation that spawned it. The stored path has to say so, or every reader that trusts the path
  // claims the memory came from the workspace — which is exactly the flat model the tree had to repair on read.
  const parentSessions = (Array.isArray(input.parentSessions) ? input.parentSessions : [])
    .filter((id) => typeof id === 'string' && id.length > 0)
    .slice(-8);

  const chain = [
    { id: user.id, kind: 'user', label: user.label, aliases: [] },
    { id: device.id, kind: 'device', label: device.label, aliases: deviceAliases },
    { id: agentId, kind: 'agent', label: `DeepSeek Harness ${harnessVersion}` },
    {
      id: nodeId('workspace', workspaceKey),
      kind: 'workspace',
      label: typeof input.workspaceLabel === 'string' && input.workspaceLabel !== '' ? input.workspaceLabel : workspaceKey,
    },
    ...parentSessions.map((parentSession) => ({
      id: nodeId('session', parentSession),
      kind: 'session',
      label: '',
      aliases: [],
    })),
    {
      id: nodeId(originKind, originKey),
      kind: originKind,
      label:
        typeof originInput.label === 'string' && originInput.label !== ''
          ? originInput.label
          : typeof input.sessionTitle === 'string'
            ? input.sessionTitle
            : '',
      // The preset is a property of a conversation's run, so it belongs on the session leaf when there is one.
      aliases: originKind === 'session' && preset !== 'unknown' ? [`preset:${preset}`] : [],
    },
  ];

  const ids = chain.map((node) => node.id);
  return {
    chain,
    nodeId: chain[chain.length - 1].id,
    path: joinPath(ids),
    links: {
      user: chain[0].id,
      device: chain[1].id,
      agent: chain[2].id,
      workspace: chain[3].id,
      // The leaf session, not the fourth node: ancestor sessions now sit between the workspace and the leaf.
      session: chain.filter((node) => node.kind === 'session').at(-1)?.id ?? chain[4].id,
    },
    deviceSource: device.source,
  };
}

/**
 * Insert or refresh every node of a chain.
 *
 * A label is only ever filled in when it was empty: the first writer usually has the good label (a session title, a
 * workspace name), and a later writer that knows less must not blank it out.
 *
 * @param db - open database.
 * @param chain - root-first node list.
 * @param now - timestamp.
 */
export function upsertChain(db, chain, now) {
  const statement = db.prepare(
    `INSERT INTO node (id, kind, parent_id, label, aliases, created_at, last_seen)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       last_seen = excluded.last_seen,
       parent_id = COALESCE(node.parent_id, excluded.parent_id),
       label = CASE WHEN node.label = '' THEN excluded.label ELSE node.label END,
       aliases = CASE
         WHEN node.aliases = '[]' THEN excluded.aliases
         ELSE node.aliases
       END`,
  );
  let parent = null;
  for (const node of chain) {
    statement.run(
      node.id,
      node.kind,
      parent,
      typeof node.label === 'string' ? node.label : '',
      JSON.stringify(node.aliases ?? []),
      now,
      now,
    );
    parent = node.id;
  }
}

/**
 * Read a node's label, so a search result can say where a memory came from without the caller joining.
 * @param db - open database.
 * @param id - node id.
 */
export function nodeLabel(db, id) {
  const row = db.prepare('SELECT label FROM node WHERE id = ?').get(id);
  return row?.label ?? '';
}

/**
 * One readable line for where an entry came from.
 *
 * The path is the semantics, so it has to be legible: ids alone (`session:28851ce6-...`) tell a reader nothing they can
 * act on, while "session「排查代理端口」← workspace「hermes」← device「invictus」" lets them decide without opening the
 * entry. Leaf first, because that is the most specific fact and the one most likely to decide the question.
 *
 * Shared by the host tools (`loci_recall` / `loci_get`) and the MCP facade (`loci_get`) so the two doors show the same
 * origin line for the same entry (8.6.15). Entries carry labels only after `attachPathLabels` has run on them.
 *
 * @param entry - an entry or hit with `pathLabels` attached.
 * @returns a short string, or '' when no provenance was recorded.
 */
export function renderOrigin(entry) {
  const labels = Array.isArray(entry.pathLabels) ? entry.pathLabels : [];
  if (labels.length === 0) return '';
  const parts = [];
  // Skip the user level from the tail-first list: the session and workspace carry the meaning.
  for (const node of [...labels].reverse()) {
    if (node.kind === 'user') continue;
    // 8.6.169 (round 218): a readable node label (e.g. a sessionTitle) can hold newlines/tabs; the origin line is a
    // single-line `from:` label in the CLI show, the host tools and the MCP facade, so fold the label like any other.
    const text = node.label === '' ? node.id : outlineFragment(node.label);
    // The ids are what within / excluding accept. Print them for the two levels a reader actually narrows by
    // (conversation and workspace) so the filter is usable with what a recall result shows; skip the repetition
    // when the label already is the id.
    const idNote =
      (node.kind === 'session' || node.kind === 'workspace') && typeof node.id === 'string' && node.id !== '' && node.id !== text
        ? ` [${renderSafe(node.id)}]`
        : '';
    parts.push((node.kind === 'session' ? `session「${text}」` : `${node.kind}「${text}」`) + idNote);
  }
  return parts.join(' ← ');
}

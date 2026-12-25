/**
 * Host wiring for Loci.
 *
 * One `apply` owns the store, the injected index, five tools, deterministic
 * the owner-only panel API, `/loci`, and a background maintenance
 * timer. Everything is an effect of this context, so disabling the plugin
 * removes all of it and leaves the database intact.
 * @module dsh-loci/host
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { cfg, effectiveConfig } from './config.js';
import { ensureMemoryRoot, layout, resolveDshHome, resolveMemoryRoot } from './paths.js';
import { createTitleReader } from './session-title.js';
import { createDescendantReader, createSessionMetaReader } from './session-meta.js';
import { syncProtocol } from './protocol.js';
import { readScopeKeys, resolveScopes } from './scope.js';
import { Store } from './store/store.js';
import { writeMeta } from './store/schema.js';
import { createIndexSection } from './inject/index-section.js';
import { createCompleter } from './record/model-route.js';
import { registerTools } from './tools/tools.js';
import { registerApiRoutes } from './api/routes.js';
import { UpdateChecker } from './update.js';
import { detectHostVersion, hostLineOf } from './host-version.js';
import { registerCommands } from './commands.js';
import { runDoctor } from './doctor.js';
import { stripInjected } from './inject/fence.js';

/**
 * Version stamped into the database, the audit lines and the panel badge.
 *
 * Read from the shipped manifest rather than written here a second time. A
 * literal beside it drifted exactly once — `package.json` said 8.1.0 while this
 * constant still said 8.0.0, and the only visible symptom was a card badge and a
 * `plugin_version` row that disagreed with what was installed. A number that
 * must equal another number has one home.
 */
const MANIFEST = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8'),
);
export const VERSION = MANIFEST.version;
// 8.6.119: the host handle's doctor() reads the same shipped engines range as the CLI and the slash command, from the
// manifest this module already loads; without it checkAgainstRange saw an undefined range and reported an outside-range
// host as "range not parsed; assumed fine".
const ENGINES = MANIFEST.engines;

/** Optional collaborators; without them the plugin still serves tools. */
export const inject = ['systemPrompt', 'tools'];

/** Cap on the per-activation assist bookkeeping. */
const ASSIST_MEMORY = 500;

/**
 * Build a logger that never throws and never depends on an optional service.
 * @param ctx - plugin context.
 * @returns `{info, warn, error, debug}`.
 */
function makeLogger(ctx) {
  const logger = ctx.logger ?? (typeof ctx.get === 'function' ? ctx.get('logger') : undefined);
  const write = (level, message) => {
    try {
      if (typeof logger?.[level] === 'function') logger[level](message);
      else if (level === 'error' || level === 'warn') console.error(message);
    } catch {
      /* logging must never break a turn */
    }
  };
  return {
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
    debug: (message) => write('debug', message),
  };
}


/**
 * Extract the text of one message's content blocks.
 *
 * Same shape as {@link firstUserText} but for a single content array, which is what a
 * `user/message` event carries.
 *
 * @param content - message content, string or blocks.
 * @returns the joined text, or `''`.
 */
function firstTextOf(content) {
  if (typeof content === 'string') return content.trim();
  if (!Array.isArray(content)) return '';
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
    .trim();
}

/**
 * Extract the first user-authored text from a pre-step message list.
 * @param messages - claimed inbox messages.
 * @returns the joined text, or `''`.
 */
function firstUserText(messages) {
  for (const message of messages ?? []) {
    if (message?.role !== 'user') continue;
    const content = message.content;
    if (typeof content === 'string') return content;
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('\n')
      .trim();
    if (text.length > 0) return text;
  }
  return '';
}

/**
 * Activate the plugin.
 * @param ctx - Cordis plugin context.
 * @param rawConfig - the Loader row config (volatile fields are live refs).
 */
export function apply(ctx, rawConfig = {}) {
  const log = makeLogger(ctx);
  const config = effectiveConfig(rawConfig);
  const read = (key) => cfg(rawConfig, key);

  // Capability self-check: fail loudly at activation instead of registering
  // tools that would throw on first call in a changed Host.
  if (typeof ctx.systemPrompt?.section !== 'function' || typeof ctx.tools?.register !== 'function') {
    log.error('loci: this Host does not expose systemPrompt.section + tools.register; refusing to activate');
    throw new Error('loci: incompatible Host (missing systemPrompt.section or tools.register)');
  }

  const home = resolveDshHome(config.home);
  // A session's title lives in its own log, and the Host's title service is not guaranteed to be injectable here (measured: the
  // injection never fired). Reading the log is deterministic; the reader caches by file size + mtime so a title is decompressed once.
  const readSessionTitle = createTitleReader(join(home, 'sessions'));
  // The tree needs the parent of a sub-agent session; the session log header is where that relation lives.
  const readSessionMeta = createSessionMetaReader(join(home, 'sessions'));
  // The sessions a conversation spawned: used to nest them in the tree and to widen what the conversation may read.
  const descendantsOfSession = createDescendantReader(join(home, 'sessions'));
  // The ancestors of a session, outermost first. The read level is symmetric: a conversation reads what it spawned and what spawned it.
  const ancestorsOfSession = (sessionId) => {
    const out = [];
    let cursor = readSessionMeta(sessionId)?.parentSession ?? null;
    let hops = 0;
    while (typeof cursor === 'string' && cursor.length > 0 && hops < 8) {
      out.unshift(cursor);
      cursor = readSessionMeta(cursor)?.parentSession ?? null;
      hops += 1;
    }
    return out;
  };
  const sessionNeighbourhood = (sessionId) => [...ancestorsOfSession(sessionId), ...descendantsOfSession(sessionId)];
  const memoryRoot = resolveMemoryRoot(home);
  ensureMemoryRoot(memoryRoot);
  const paths = layout(memoryRoot);
  log.info(`loci: using ${memoryRoot}`);

  // Declared here rather than below the protocol install, because the protocol's removal effect is one of the first
  // things that needs registering and disposal order matters: effects run in reverse registration order.
  const disposers = [];

  // Put the trigger protocol into the user's governance file, and take it out again on dispose.
  //
  // The block is the only reason recording happens at all: memory is written by the working model choosing to call
  // `loci_record`, so without a reminder at the right moment nothing is ever recorded. That makes this the one place
  // where the plugin writes outside its own directory, which is why it writes a delimited region that is replaced and
  // removed as a whole unit (`docs/CONTENT-OWNERSHIP.md`, `src/host/protocol.js`).
  //
  // Failures are logged and ignored: a read-only or locked AGENTS.md must not stop the plugin from loading, and the
  // tools work without the reminder — they are simply harder to discover.
  const agentsFile = join(home, 'AGENTS.md');
  let protocolInstalled = false;

  // Skip the block when the system-prompt registry already carries this protocol.
  //
  // Both deliveries say the same thing, so installing both costs the text twice on every turn and leaves two copies that can
  // drift apart. The registry is strictly the better delivery — system role, no directory discovery — so where it is present
  // the block is redundant.
  //
  // The check reads the registry rather than a config flag on purpose: a flag would be one more thing to keep in sync with
  // reality, while the registry either contains the entry or it does not. `owner` is what identifies it, so a person who
  // copies the text into an entry of their own still suppresses the duplicate.
  const registryPath = join(home, 'prompts', 'registry.json');
  let registryCarriesProtocol = false;
  try {
    const registry = JSON.parse(readFileSync(registryPath, 'utf8'));
    const entries = Array.isArray(registry?.entries) ? registry.entries : [];
    registryCarriesProtocol = entries.some((entry) => entry?.owner === 'dsh-loci' && entry?.enabled !== false);
  } catch {
    // No registry, or not readable: fall through and install the block. That is the zero-dependency path.
  }

  if (registryCarriesProtocol) {
    log.info('loci: protocol is delivered by the prompt registry; AGENTS.md block not installed');
    // Remove a block an older version left behind, so upgrading stops paying for it.
    try {
      const removed = syncProtocol(agentsFile, { apply: false });
      if (removed.changed) log.info(`loci: removed the superseded AGENTS.md protocol block (${removed.action})`);
    } catch (error) {
      log.warn(`loci: could not remove the old protocol block: ${String(error?.message ?? error)}`);
    }
  } else try {
    const synced = syncProtocol(agentsFile, { apply: true });
    protocolInstalled = synced.action === 'installed' || synced.action === 'replaced' || synced.action === 'created';
    if (synced.changed) log.info(`loci: protocol ${synced.action} in ${agentsFile}`);
    if (synced.action === 'broken') log.warn(`loci: protocol block left alone: ${synced.reason}`);
  } catch (error) {
    log.warn(`loci: could not write the protocol block: ${String(error?.message ?? error)}`);
  }
  // **Take it back out when this plugin stops running.**
  //
  // The earlier version of this file said it did, and did not: `syncProtocol(..., {apply:false})` existed but nothing
  // ever called it, so disabling the plugin left a standing instruction in a global governance file telling every
  // future conversation to call `loci_record` — for a tool that no longer exists. That is not untidiness; it is a
  // rollback that silently does not roll back.
  //
  // Registered before the store's close effect so it runs after it on unwind, and guarded so a failure here cannot
  // stop the plugin from disposing.
  disposers.push(
    ctx.effect(
      () => () => {
        if (!protocolInstalled) return;
        try {
          const removed = syncProtocol(agentsFile, { apply: false });
          if (removed.changed) log.info(`loci: protocol ${removed.action} from ${agentsFile}`);
        } catch (error) {
          log.warn(`loci: could not remove the protocol block: ${String(error?.message ?? error)}`);
        }
      },
      'loci: protocol block',
    ),
  );

  // The model route, shared between the injection scope that builds it and the `agent/pre-step`
  // handler that uses it for the rewrite rescue. A mutable holder rather than a closure variable
  // because the two live in different Cordis scopes.
  const modelRoute = { complete: undefined };
  /**
   * The most recent user message text per session, tracked here rather than through `capture`.
   *
   * `capture` deliberately ignores messages whose `source.kind` is not `user`, because durable
   * extraction must not treat an injected prompt as something the person said. Retrieval has the
   * opposite requirement: a turn opened by a harness-injected message still has a question worth
   * searching for, and reading nothing there made the rewrite rescue report "query too short" on
   * every goal round while every other part of the chain worked.
   */
  const lastUserText = new Map();
  /**
   * A short transcript per session, kept here for the same reason `lastUserText` is.
   *
   * `capture` filters `user/message` by `source.kind === 'user'`, which is right for durable
   * extraction and wrong for anything that needs the conversation: curation kept reporting
   * "nothing to read" while the session demonstrably had a transcript. This buffer keeps what the
   * events actually carry, bounded, and the capture buffer stays exactly as it was.
   */
  const transcripts = new Map();
  const TRANSCRIPT_KEEP = 40;
  /** What the tracker has seen, so a silent no-op can be told from a wrong shape. */
  const trackerSeen = { messages: 0, shapes: new Set(), sources: new Set() };
  // Record which Harness this store is actually running on. `engines.dsh` is a
  // range; this field is the only one that says which point release met the file,
  // so a support report can be checked instead of guessed at.
  const detectedHost = detectHostVersion();
  const store = new Store({
    memoryRoot,
    paths,
    config,
    log,
    pluginVersion: VERSION,
    hostVersion: detectedHost?.version,
    live: read,
  });
  if (detectedHost !== undefined) {
    try {
      store.db
        .prepare("INSERT INTO meta (key, value) VALUES ('host_version', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
        .run(detectedHost.version);
    } catch {
      /* recording is best effort */
    }
    log?.info?.(`loci: host ${detectedHost.version} (${hostLineOf(detectedHost.version)})`);
  }

  const updates = new UpdateChecker({
    currentVersion: VERSION,
    registry: read('updateRegistry'),
    log,
  });

  const indexSection = createIndexSection({
    store,
    config: read,
    log,
    resolveContext: (assembly) => {
      const session = assembly?.agent?.session;
      if (session === undefined) return undefined;
      // A conversation that manages memory must never be shown memory. This is the hard
      // constraint, and it is checked first and by its own stored fact: before schema v6 the
      // property held only because subagents happen to have `delegationDepth > 0`, which is a
      // fact about delegation rather than about being a manager, and would have broken silently
      // the first time a manager ran as a top-level session.
      if (store.injectionExemptReason(session.id) !== undefined) return undefined;
      if ((session.header?.delegationDepth ?? 0) > 0) return undefined;
      const scopes = resolveScopes({ sessionId: session.id, cwd: session.header?.cwd });
      return {
        sessionId: session.id,
        scopeKey: scopes.workspace,
        // Recorded so a surface outside the session (the panel's memory-boundary selector)
        // can resolve the same scopes: a scope key is a hash and cannot be reversed.
        cwd: scopes.cwd,
        scopeKeys: readScopeKeys(scopes, { includeGlobal: read('includeGlobal') }),
        scopeLabel: `workspace:${scopes.labels.workspace}`,
        // What the slice retrieves against. `PromptSection.text` receives only `{scope,
        // signal}`, so the question has to be handed in from here. The dedicated tracker wins over
        // the capture buffer because capture filters by source kind and this surface must not.
        lastUserText: lastUserText.get(session.id),
      };
    },
  });

  // Disposal runs in reverse registration order, so this must be registered
  // FIRST to run LAST: closing the database before everything else has finished using it turns shutdown work into
  // logged-and-lost errors. The integrity check lives in `doctor()` for the same reason — a synchronous check over
  // every row on the agent's event loop is not something a shutdown should do.
  disposers.push(
    ctx.effect(
      () => () => {
        try {
          store.close();
        } catch (error) {
          log.warn(`loci: store close failed: ${String(error?.message ?? error)}`);
        }
      },
      'loci: store close',
    ),
  );

  disposers.push(ctx.effect(() => ctx.systemPrompt.section(indexSection), 'loci: index section'));
  // `modelComplete` is a getter, not the function: the route is built inside the injection scope, which
  // may resolve after the tools register. Passing a closure keeps the tool honest about "no route yet".
  disposers.push(
    ctx.effect(
      () =>
        registerTools(ctx, {
          store,
          config: read,
          log,
          // The Host owns session titles; the store only ever records a snapshot. Reading it here makes the title a fact about the
          // session rather than something the model has to remember to pass.
          // Host first (in memory, free), then the log under the throttle above: a write for a session that has never had a title
          // should get one now, not ten minutes later.
          // A conversation reads what the sessions it spawned recorded.
          sessionDescendants: sessionNeighbourhood,
          sessionAncestors: ancestorsOfSession,
          sessionTitle: (session) => {
            try {
              const title = ctx.get('sessionTitle')?.get(session)?.title;
              if (typeof title === 'string' && title.length > 0) return title;
            } catch {
              // fall through to the log
            }
            return resolveTitleByLog(session?.id) ?? undefined;
          },
          // Told after a write has been stored, so history fills in as a side effect of ordinary work.
          afterWrite: () => backfillMissingTitles(2),
          modelComplete: () => modelRoute.complete,
          // The harness version travels into every memory's provenance. It is the harness, not the agent preset: a
          // memory that only reproduces on one version is a fact worth carrying, while a preset is one person's setting.
          hostVersion: detectedHost?.version,
        }),
      'loci: tools',
    ),
  );

  // Session titles, without a timer.
  //
  // A title is only needed when something is recorded, so nothing runs on a clock: a write asks for the title it is about, and then
  // drains a couple of older sessions that still have none. Two bounds keep that honest — the **log read is throttled per session** (the
  // current session's log changes every turn, and re-decompressing 40 MB on each write is not a cost a record call should pay), and the
  // **drain is capped** so a write never turns into a batch job.
  const titleReadAt = new Map();
  /** How often one session's log may be decompressed for a title. */
  const TITLE_READ_INTERVAL_MS = 10 * 60 * 1000;

  /**
   * The session's title, from the Host when it can answer and from the log otherwise — at most once per interval per session.
   *
   * @param sessionId - session id; the Host form and the bare form both resolve.
   * @returns title text, or null.
   */
  const resolveTitleByLog = (sessionId) => {
    const key = String(sessionId ?? '');
    if (key.length === 0) return null;
    const last = titleReadAt.get(key) ?? 0;
    const now = Date.now();
    if (now - last < TITLE_READ_INTERVAL_MS) return null;
    titleReadAt.set(key, now);
    return readSessionTitle(key);
  };

  /**
   * Fill in snapshots for sessions that still have none, a few at a time.
   *
   * Fire-and-forget: the caller is a tool that has already answered its result, so a failure here can never surface as a failed write.
   * The audit line is the only trace, and only when something was asked.
   *
   * @param limit - most sessions to look at in this pass.
   */
  const backfillMissingTitles = (limit = 2) => {
    let asked = 0;
    try {
      const ids = store.sessionsMissingTitles(limit);
      asked = ids.length;
      if (ids.length === 0) return;
      const entries = [];
      for (const id of ids) {
        const title = titleReadAt.get(String(id)) === undefined ? readSessionTitle(id) : null;
        if (typeof title === 'string' && title.trim().length > 0) entries.push({ sessionId: id, title });
      }
      const filled = store.fillSessionTitles(entries);
      store.audit.append('maintenance', { task: 'title-backfill', asked, filled, trigger: 'write' }, { sync: false });
      if (filled > 0) log.info?.(`loci: filled ${filled} session-title snapshot(s)`);
    } catch (error) {
      try {
        store.audit.append('maintenance', { task: 'title-backfill', asked, error: String(error?.message ?? error).slice(0, 160), trigger: 'write' });
      } catch {
        /* the audit itself is best-effort here */
      }
    }
  };

  // Optional collaborators come and go with the composition: acquire them
  // through `ctx.inject` so the panel API and `/loci` mount whenever the
  // service appears, instead of being skipped forever because it was not yet
  // there at activation time (measured: the Web profile mounts `connection`
  // after a profile-installed bundle activates).
  disposers.push(
    ctx.inject(['connection'], (child) =>
      child.effect(
        () =>
          registerApiRoutes(child, {
            store,
            paths,
            config,
            log,
            updates,
            version: VERSION,
            // Which session spawned which: read from the session logs, used to nest sub-agent sessions under their parent.
            sessionParent: (sessionId) => readSessionMeta(sessionId)?.parentSession ?? null,
            // A session node with no snapshot title (a parent that recorded nothing) still has a title in its own log.
            sessionTitle: (sessionId) => readSessionTitle(sessionId) ?? undefined,
            sessionDescendants: sessionNeighbourhood,
            // The sidebar card and panel pass the session currently in the main view. Resolve its
            // working directory from the live session (current directory may have changed) or the
            // persisted header, so the read set follows what the user is looking at instead of
            // whichever concurrent session last assembled a prompt.
            sessionCwd: (sessionId) => {
              try {
                const live = typeof ctx.get === 'function' ? ctx.get('sessions')?.get?.(sessionId) : undefined;
                const current = live === undefined ? undefined : typeof ctx.get === 'function' ? ctx.get('workingDirectory')?.get?.(live) : undefined;
                const cwd = typeof current === 'string' && current.length > 0 ? current : typeof live?.header?.cwd === 'string' ? live.header.cwd : readSessionMeta(sessionId)?.cwd;
                return typeof cwd === 'string' && cwd.length > 0 ? cwd : undefined;
              } catch {
                return undefined;
              }
            },
          }),
        'loci: panel api',
      ),
    ),
  );
  disposers.push(
    ctx.inject(['commands'], (child) =>
      child.effect(() => registerCommands(child, { store, paths, config, log, sessionDescendants: sessionNeighbourhood }), 'loci: commands'),
    ),
  );
  // The rewrite rescue needs a model route. `llm` is provided by whichever provider
  // bundle the profile installed; when it is absent the rescue simply stays off.
  //
  // `agentDefaultModel` is injected with `llm` because the plugin has no agent of its own: reading
  // `child.agent` threw "cannot get property 'agent' without inject", which left provider and model
  // undefined and made every call return an empty string. The default selection is the only correct
  // answer here — this is a background pass, not a conversation, so there is no session to inherit.
  disposers.push(
    ctx.inject(['llm', 'agentDefaultModel'], (child) =>
      child.effect(() => {
        // Read the model selection defensively: a getter on a traced context can throw, and a
        // throw here is what previously stopped the whole route at the line below.
        const note = (step, detail) => {
          try {
            writeMeta(store.db, `llm_${step}`.replace(/[^a-z0-9_]/gi, '_').slice(0, 60), String(detail));
          } catch {
            /* diagnostic only */
          }
        };
        let provider;
        let model;
        try {
          const selection = child.agentDefaultModel?.currentSelection?.();
          note('route_seen', String(Date.now()));
          provider = selection?.provider ?? undefined;
          model = selection?.model ?? undefined;
          note('selection', `${provider ?? '(none)'} / ${model ?? '(none)'}`);
        } catch (error) {
          note('selection_error', String(error?.message ?? error));
        }
        const route = createCompleter({ llm: child.llm, provider, model, record: note });
        const complete = route.complete;
        note('complete', route.reason);
        // Published for handlers registered outside this injection scope — the rewrite rescue
        // lives on `agent/pre-step`, which is a sibling of this callback, not a child of it.
        modelRoute.complete = complete;
        if (complete === undefined) return () => {};
        return () => {
          modelRoute.complete = undefined;
        };
      }, 'loci: model route'),
    ),
  );

  // Track the newest user-message text per session, independent of `capture`'s source filtering.
  // Registration order matters only in that this must exist before the first assembly.
  disposers.push(
    ctx.effect(() =>
      ctx.on('session/event', (session, event) => {
        // Count what arrives, not just what is kept: "the listener never fired" and "it fired and
        // the content had no text" look identical from the outside, and only one of them is a bug
        // in this file. The counter is the difference.
        try {
          if (event?.type === 'user/message') {
            trackerSeen.messages += 1;
            const shape = Array.isArray(event.data?.content) ? 'array' : typeof event.data?.content;
            trackerSeen.shapes.add(shape);
            if (event.data?.source?.kind !== undefined) trackerSeen.sources.add(String(event.data.source.kind));
            writeMeta(store.db, 'user_tracker', JSON.stringify({
              messages: trackerSeen.messages,
              shapes: [...trackerSeen.shapes],
              sources: [...trackerSeen.sources],
              tracked: lastUserText.size,
            }));
          }
        } catch {
          /* diagnostic only */
        }
        if (event?.type !== 'user/message') return;
        // The message carries the block this plugin injected during `agent/pre-step`, because the log is
        // written after that. Everything downstream — the curator's transcript, rule extraction — treats
        // this as what the person said, so the block has to come off here. Storing it produced entries
        // whose titles were index lines quoting other entries, and the loop had already run twice.
        const text = stripInjected(firstTextOf(event.data?.content));
        if (text.length === 0) return;
        if ((session?.header?.delegationDepth ?? 0) > 0) return;
        if (lastUserText.size >= 256) lastUserText.clear();
        lastUserText.set(session.id, text);
        const transcript = transcripts.get(session.id) ?? [];
        transcript.push({ role: 'user', text });
        if (transcript.length > TRANSCRIPT_KEEP) transcript.shift();
        if (transcripts.size >= 256) transcripts.clear();
        transcripts.set(session.id, transcript);
      }),
    ),
  );
  disposers.push(
    ctx.effect(() =>
      ctx.on('session/event', (session, event) => {
        if (event?.type !== 'assistant/message') return;
        if ((session?.header?.delegationDepth ?? 0) > 0) return;
        const text = firstTextOf(event.data?.message?.content) || firstTextOf(event.data?.content);
        if (text.length === 0) return;
        const transcript = transcripts.get(session.id) ?? [];
        transcript.push({ role: 'assistant', text });
        if (transcript.length > TRANSCRIPT_KEEP) transcript.shift();
        if (transcripts.size >= 256) transcripts.clear();
        transcripts.set(session.id, transcript);
      }),
    ),
  );


  // The per-turn recall slice, and the rewrite that backs it up when it misses.
  //
  // This is the only surface that can do it. `systemPrompt.assemble` runs *before* this waterfall, and
  // at that moment the turn's message is still in the agent's inbox — claimed, not yet in the session
  // log — so the section cannot see what was just asked. It used to search by the *previous* message
  // instead, which meant a turn that changed the subject was handed memory about the old one and
  // nothing noticed, because a stale query that happens to match looks exactly like a hit.
  //
  // Background maintenance: TTLs, index repair, query-planner statistics, and
  // (when enabled) embedding backfill. Never on the request path.
  if (read('maintenanceMode') === 'sweep') {
    const intervalMs = Math.max(30 * 60 * 1000, read('maintenanceIntervalHours') * 3600 * 1000);
    const run = async () => {
      try {
        store.maintenance();
        await store.backfillEmbeddings();
      } catch (error) {
        log.warn(`loci: maintenance failed: ${String(error?.message ?? error)}`);
      }
    };
    const first = setTimeout(run, Math.min(60_000, intervalMs));
    first.unref?.();
    const timer = setInterval(run, intervalMs);
    timer.unref?.();
    disposers.push(
      ctx.effect(
        () => () => {
          clearTimeout(first);
          clearInterval(timer);
        },
        'loci: maintenance timer',
      ),
    );
  }


  // No `capture` here: the capture layer was deleted with the extraction pipeline. Leaving the name in this object
  // literal was a ReferenceError thrown at the *end* of `apply()` — after the protocol block had already been written
  // to AGENTS.md and the tools registered — so the plugin looked half-installed and the governance file was left
  // modified. Nothing caught it because no test ever called the host `apply()`.
  return {
    store,
    paths,
    doctor: () => runDoctor({ store, paths, config, engines: ENGINES }),
    dispose: () => {
      for (const dispose of disposers.reverse()) {
        try {
          dispose?.();
        } catch {
          /* one failing disposer must not block the rest */
        }
      }
    },
  };
}

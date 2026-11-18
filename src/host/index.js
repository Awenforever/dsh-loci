/**
 * Host wiring for Loci.
 *
 * One `apply` owns the store, the injected index, five tools, deterministic
 * the owner-only panel API, `/loci`, and a background maintenance
 * timer. Everything is an effect of this context, so disabling the plugin
 * removes all of it and leaves the database intact.
 * @module dsh-loci/host
 */
import { join } from 'node:path';
import { cfg, effectiveConfig } from './config.js';
import { ensureMemoryRoot, layout, resolveDshHome, resolveMemoryRoot } from './paths.js';
import { syncProtocol } from './protocol.js';
import { readScopeKeys, resolveScopes } from './scope.js';
import { Store } from './store/store.js';
import { writeMeta } from './store/schema.js';
import { createIndexSection, renderAssistBlock } from './inject/index-section.js';
import { injectedMessage, withMessage } from './inject/message.js';
import { createCompleter } from './record/model-route.js';
import { registerTools } from './tools/tools.js';
import { registerApiRoutes } from './api/routes.js';
import { UpdateChecker } from './update.js';
import { detectHostVersion, hostLineOf } from './host-version.js';
import { registerCommands } from './commands.js';
import { runDoctor } from './doctor.js';
import { rescueMiss } from './recall/rescue.js';
import { composeSliceMessage } from './recall/compose.js';
import { stripInjected } from './inject/fence.js';

/** Version stamped into the database and diagnostics. */
export const VERSION = '7.2.1';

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
 * Append a recall block to the messages this step is about to send.
 *
 * Added rather than merged, because the system prompt section is already rendered by the time the
 * waterfall runs — and because a memory that arrives as conversation content is auditable in the
 * transcript, which a silently altered system prompt is not.
 *
 * **The message must satisfy the Host's `user/message` contract or the conversation will not reopen.**
 * 7.2.0 shipped this function without an `id`; the message worked for the rest of the session and the Host
 * refused it on the next load, which cost six conversations and 108 hand-repaired events. The shape now comes
 * from `inject/message.js`, so a call site cannot build an invalid one.
 *
 * @param decision - the waterfall's decision object.
 * @param text - the recall block.
 * @returns a new decision with one more message.
 */
function withRecallMessage(decision, text) {
  return withMessage(decision, injectedMessage({ text }));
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
  try {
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
      () => registerTools(ctx, { store, config: read, log, modelComplete: () => modelRoute.complete }),
      'loci: tools',
    ),
  );
  // Optional collaborators come and go with the composition: acquire them
  // through `ctx.inject` so the panel API and `/loci` mount whenever the
  // service appears, instead of being skipped forever because it was not yet
  // there at activation time (measured: the Web profile mounts `connection`
  // after a profile-installed bundle activates).
  disposers.push(
    ctx.inject(['connection'], (child) =>
      child.effect(() => registerApiRoutes(child, { store, paths, config, log, updates, version: VERSION }), 'loci: panel api'),
    ),
  );
  disposers.push(
    ctx.inject(['commands'], (child) =>
      child.effect(() => registerCommands(child, { store, paths, config, log }), 'loci: commands'),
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
  // So the section now renders only what does not depend on the question (rules, the count pointer, the
  // pending notice), and everything query-dependent happens here, where the question exists.
  disposers.push(
    ctx.effect(
      () =>
        ctx.on('agent/pre-step', async (payload, next) => {
          const decision = await next();
          try {
            if (read('recallMode') !== 'slice') return decision;
            if (decision?.kind !== 'enter' || payload?.step !== 1) return decision;
            const session = payload?.agent?.session;
            if (session === undefined || (session.header?.delegationDepth ?? 0) > 0) return decision;
            if (store.injectionExemptReason(session.id) !== undefined) return decision;
            const query = firstUserText(decision.messages);
            if (query.length < 2) return decision;

            const scopes = resolveScopes({ sessionId: session.id, cwd: session.header?.cwd });
            const scopeKeys = readScopeKeys(scopes, { includeGlobal: read('includeGlobal') });
            const evaluatedAt = Date.now();

            // The slice itself, synchronous and free.
            const slice = composeSliceMessage({
              store,
              scopeKeys,
              scopeLabel: scopes.labels.workspace,
              query,
              now: evaluatedAt,
            });
            if (slice.ids.length > 0) {
              try {
                store.audit.append('recall-slice', {
                  sessionId: session.id,
                  turn: payload?.turn ?? null,
                  queryChars: query.length,
                  tier: slice.slice.tier,
                  ids: slice.ids,
                  bytes: slice.bytes,
                });
              } catch {
                /* diagnostic only */
              }
              return withRecallMessage(decision, slice.text);
            }

            // Nothing matched. Only now is a model call worth paying for.
            if (read('recallRewrite') !== 'on-miss' || modelRoute.complete === undefined) return decision;
            const rescue = await rescueMiss({
              store,
              sessionId: session.id,
              scopeKeys,
              scopeKey: scopes.workspace,
              complete: modelRoute.complete,
              now: evaluatedAt,
              log,
              query,
              turnKey: payload?.turn,
            });
            if (rescue.rescued !== true || rescue.text.length === 0) return decision;
            return withRecallMessage(decision, rescue.text);
          } catch (error) {
            log?.debug?.(`loci: recall slice failed: ${String(error?.message ?? error)}`);
            return decision;
          }
        }),
    ),
  );

  // Optional, bounded, once-per-session recall assist.
  const assisted = new Set();
  disposers.push(
    ctx.effect(
      () =>
        ctx.on('agent/pre-step', async (payload, next) => {
          const decision = await next();
          try {
            if (read('recallAssist') !== 'session-start') return decision;
            if (decision?.kind !== 'enter' || payload?.step !== 1) return decision;
            const session = payload?.agent?.session;
            if (session === undefined || (session.header?.delegationDepth ?? 0) > 0) return decision;
            // The assist is a second injection surface. An exemption that only covered the
            // section would leave the manager shaped by exactly the memory it is curating, so
            // both surfaces consult the same stored fact.
            if (store.injectionExemptReason(session.id) !== undefined) return decision;
            if (assisted.has(session.id)) return decision;
            const query = firstUserText(decision.messages);
            if (query.length < 2) return decision;
            const scopes = resolveScopes({ sessionId: session.id, cwd: session.header?.cwd });
            const assistScopeKeys = readScopeKeys(scopes, { includeGlobal: read('includeGlobal') });
            // One instant, used for the evaluation *and* the record. Reading the clock
            // twice would make the recorded time disagree with the time the ranking saw,
            // and R3 asks that a replay of (snapshot, query, scopes, now) reproduce the
            // same ids — which only holds if both halves use the same value.
            const evaluatedAt = Date.now();
            const snapshotRev = store.indexRev?.() ?? null;
            const assist = await renderAssistBlock({
              store,
              scopeKeys: assistScopeKeys,
              query,
              maxBytes: read('recallAssistBytes'),
              sessionId: session.id,
              scopeKey: scopes.workspace,
              now: evaluatedAt,
            });
            assisted.add(session.id);
            if (assisted.size > ASSIST_MEMORY) assisted.clear();
            if (assist.text.length === 0) return decision;
            // Record it. This path injected entries into the conversation and wrote
            // nothing anywhere, so the panel could not answer "why did this appear in
            // that session" — the project's own R4 rule, broken by its own feature.
            try {
              store.recordInjection({
                sessionId: session.id,
                scopeKey: scopes.workspace,
                cwd: scopes.cwd,
                bytes: assist.bytes,
                listed: assist.ids.length,
                hidden: 0,
                ids: assist.ids,
                source: 'assist',
                ts: evaluatedAt,
                indexRev: snapshotRev,
              });
            } catch (error) {
              // Recording must never break the turn it is recording.
              log.warn(`loci: could not record the recall injection: ${String(error?.message ?? error)}`);
            }
            return withMessage(
              decision,
              injectedMessage({ text: assist.text, summary: 'memory recall' }),
            );
          } catch (error) {
            log.warn(`loci: recall assist failed: ${String(error?.message ?? error)}`);
            return decision;
          }
        }),
      'loci: recall assist',
    ),
  );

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
    doctor: () => runDoctor({ store, paths, config }),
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

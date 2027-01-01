/**
 * Owner-only JSON API behind the settings page and the sidebar panel.
 *
 * Every route is an *exact* `connection.fetch` route, so the Host's browser
 * fence (same-origin, authenticated owner Peer, `/api` prefix) applies before a
 * handler runs. On top of that: JSON content type required for writes, a hard
 * body cap, and no CORS headers. The panel is a local admin surface, so its
 * list/search default to every scope; the agent's tools never do.
 * @module dsh-loci/api
 */
import { readScopeKeys, resolveScopes, effectiveWriteScope, scopeChoices, SCOPE_KINDS } from '../scope.js';
import { budgetFor, utf8Bytes } from '../budget.js';
import { search, decodeCursor } from '../store/search.js';
import { exportMarkdown, importMarkdown } from '../store/export.js';
import { renderIndexBody } from '../inject/index-section.js';
import { buildActivity, buildKnowledge } from '../store/activity.js';
import { readProcedureForest } from '../store/procedure-tree.js';
import { applyBoundaryOperation, boundaryOperationEnvelope, BOUNDARY_OPERATIONS } from '../store/boundary-algebra.js';
import { buildVerifyPreview } from '../verify-cmd-preview.js';
import { importPeer } from '../store/importers.js';
import { PANEL_DOCK_SPEC, PANEL_DOCK_VERSION, needsInstall, panelDockModulesDir, readInstalledVersion } from '../panel-dock.js';
import { parseAsOfInstant } from '../asof.js';

/** Refuse request bodies above this size. */
export const MAX_BODY_BYTES = 256 * 1024;

/** Default page size for the panel. */
const PANEL_PAGE = 50;

/** JSON response helper. */
function json(value, status = 200) {
  return new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  });
}

/** Read a JSON body with the size cap applied. */
async function readJson(request) {
  const type = request.headers.get('content-type') ?? '';
  if (!type.toLowerCase().includes('application/json')) {
    return { error: json({ error: 'content-type must be application/json' }, 415) };
  }
  const length = Number(request.headers.get('content-length') ?? '0');
  if (Number.isFinite(length) && length > MAX_BODY_BYTES) return { error: json({ error: 'body too large' }, 413) };
  const text = await request.text();
  if (Buffer.byteLength(text, 'utf8') > MAX_BODY_BYTES) return { error: json({ error: 'body too large' }, 413) };
  try {
    const parsed = JSON.parse(text);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { error: json({ error: 'body must be a JSON object' }, 400) };
    }
    return { value: parsed };
  } catch {
    return { error: json({ error: 'body is not valid JSON' }, 400) };
  }
}

/** Scope keys for an administrative read. */
function adminScopeKeys(store, scope) {
  if (typeof scope === 'string' && ['session', 'workspace', 'project', 'global'].includes(scope)) {
    return store.allScopeKeys().filter((key) => key.startsWith(`${scope}:`));
  }
  return store.allScopeKeys();
}

/**
 * A whole-number query parameter for the panel's read routes: digits only, clamped to [min, max]; anything else
 * (missing, blank, fractional, negative, non-numeric, unsafe) gives the route's default. 8.6.123: the routes used
 * Math.max(min, Math.min(max, Number(param ?? fallback))) — `limit=abc` or `limit=2.5` became NaN and reached SQLite
 * as LIMIT NaN (a 400 "datatype mismatch" on /knowledge and /list, a silent empty list on /audit and /activity), and
 * `offset=1.5` / `offset=abc` on /list and /archived were passed to OFFSET unchanged. The contract here is the same as
 * the old clamps for valid integers and a real default for everything malformed.
 */
function queryWhole(url, name, fallback, min, max) {
  const raw = url.searchParams.get(name);
  let value = fallback;
  if (raw !== null && /^\d+$/.test(raw.trim())) {
    const parsed = Number(raw.trim());
    if (Number.isSafeInteger(parsed)) value = parsed;
  }
  return Math.max(min, Math.min(max, value));
}

/** The synthetic scope context the panel writes to when it creates an entry. */
function panelScopes(body) {
  return resolveScopes({ sessionId: body.sessionId ?? 'panel', cwd: body.cwd });
}

/**
 * Register every route on the Host connection service.
 * @param ctx - plugin context that owns the registrations.
 * @param deps - `store`, `paths`, `config`, `log`, `updates`.
 * @returns disposer.
 */
export function registerApiRoutes(ctx, deps) {
  const connection = ctx.get('connection');
  if (connection?.fetch?.register === undefined) {
    deps.log?.info?.('loci: no connection service; panel API not mounted (tools and index still work)');
    return () => {};
  }
  // sessionParent comes from the session logs (index.js builds the reader); without it the tree falls back to flat sessions.
  const { store, paths, config, log, sessionParent, sessionDescendants, sessionTitle } = deps;
  const disposers = [];
  const route = (path, methods, handler) => {
    const dispose = connection.fetch.register({
      path,
      methods,
      requestBody: 'buffered',
      fetch: async (request) => {
        try {
          return await handler(request);
        } catch (error) {
          log?.warn?.(`loci: ${path} failed: ${String(error?.message ?? error)}`);
          return json({ error: String(error?.message ?? error) }, 400);
        }
      },
    });
    disposers.push(dispose);
  };

  // The read set for a conversation the UI names explicitly. The card and panel pass the session in the
  // main view (`?session=`); without that, concurrent sessions overwrite whichever one last assembled a
  // prompt and the card describes the wrong conversation. `?cwd=` is supported for preview parity.
  const readSetFor = ({ cwd, sessionId } = {}) => {
    const effectiveCwd =
      typeof cwd === 'string' && cwd.length > 0
        ? cwd
        : typeof sessionId === 'string' && sessionId.length > 0 && typeof deps.sessionCwd === 'function'
          ? deps.sessionCwd(sessionId)
          : undefined;
    const resolved = resolveScopes({
      cwd: effectiveCwd,
      sessionId,
      sessionIds: typeof sessionId === 'string' && sessionId.length > 0 && typeof sessionDescendants === 'function' ? sessionDescendants(sessionId) : undefined,
    });
    return readScopeKeys(resolved, { includeGlobal: config.includeGlobal !== false });
  };

  route('/api/loci/stats', ['GET'], async (request) => {
    // `?all=1` keeps the admin view. `?session=<id>` describes the conversation the user is viewing (the card
    // and panel pass it); without it the route falls back to the last assembled conversation so older clients
    // and tests keep working.
    const url = new URL(request.url);
    const sessionParam = url.searchParams.get('session');
    const scopeKeys =
      url.searchParams.get('all') === '1'
        ? store.allScopeKeys()
        : typeof sessionParam === 'string' && sessionParam.length > 0
          ? readSetFor({ sessionId: sessionParam })
          : store.activeScopeKeys();
    return json({
      ...store.stats({ scopeKeys }),
      pluginVersion: deps.version ?? '0.0.0',
      // The two numbers a reader needs to make sense of the page: the section's own ceiling (so an injection's bytes have a denominator)
      // and the mode (so "why are there injections at all" is answerable without reading the config screen).
      surface: { sectionMaxBytes: config.sectionMaxBytes, recallMode: config.recallMode },
      injections: store.recentInjections(50),
      audit: store.auditTail(50),
      // Which entries spend prompt bytes and are never opened. Aggregate request
      // stats cannot answer this, which is why schema v2 added per-entry counters.
      usage: store.usageReport({ scopeKeys, limit: 50 }),
      // Where entries sit in memory units, and how the clock got where it is. The question "how old
      // is this" has exactly one answer in this product, and the panel should be able to show it.
      //
      // **The axis is not scoped, and that is deliberate.** Scope answers "what may this conversation read";
      // the axis answers "where is my memory". Scoping the picture to the current conversation made it show a
      // handful of dots or none at all, because entries live in the session scope they were written under — a
      // map of one room is not a map. The counts beside it stay scoped, because those describe what this
      // conversation can see.
      mu: store.muPositions({ scopeKeys: store.allScopeKeys() }),
      // How far back the axis can speak; see `clockHistory` in config.js.
      muTrail: store.muTrail(config.clockHistory ?? 240),
    });
  });

  // The memory boundary of the conversation the panel is describing.
  //
  // `?session=<id>` names the main-view conversation explicitly (newer UI passes it); without it the route
  // falls back to whichever conversation the Host last assembled a prompt for. GET returns the choice in
  // force and where it actually lands; POST stores it for that conversation.
  route('/api/loci/scope', ['GET', 'POST'], async (request) => {
    // One registration handling both verbs on purpose: `connection.fetch.register` is keyed by
    // path, so registering the same path twice would be at best redundant and at worst a
    // duplicate-registration error at load time.
    const targetSession = (explicit) => {
      const url = new URL(request.url);
      const requested = url.searchParams.get('session') ?? (typeof explicit === 'string' && explicit.length > 0 ? explicit : undefined);
      if (typeof requested === 'string' && requested.length > 0) {
        const cwd = typeof deps.sessionCwd === 'function' ? deps.sessionCwd(requested) : undefined;
        return { sessionId: requested, cwd };
      }
      return store.activeSession();
    };
    if (request.method !== 'POST') {
      const active = targetSession();
      const sessionId = active?.sessionId;
      const scopes = resolveScopes({
    sessionId,
    cwd: active?.cwd,
    // The same rule the tools use: a reader sees what the sessions it spawned recorded.
    sessionIds: typeof sessionDescendants === 'function' ? sessionDescendants(sessionId) : undefined,
  });
      const override = store.getSessionScope(sessionId);
      const chosen = effectiveWriteScope(scopes, { override, configured: config.defaultScope });
      return json({
        sessionId: sessionId ?? null,
        mode: chosen.mode,
        override: override ?? null,
        effective: chosen.scope,
        reason: chosen.reason,
        projectRootFound: scopes.projectRootFound,
        // True when this conversation's directory was never recorded (rows written before
        // schema v5). The labels are then a placeholder until the next request; the effective
        // scope is still correct, because it does not depend on knowing the directory.
        directoryKnown: scopes.cwd !== undefined,
        labels: {
          session: scopes.labels.session,
          project: scopes.labels.project,
          workspace: scopes.labels.workspace,
          global: scopes.labels.global,
        },
        canProject: scopes.projectRootFound,
        choices: scopeChoices(),
      });
    }

    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const body = parsed.value;
    const active = targetSession(body.sessionId);
    if (active === undefined) return json({ error: 'no active conversation yet' }, 409);
    const mode = body.mode;
    if (mode !== undefined && mode !== 'auto' && !SCOPE_KINDS.includes(mode)) {
      return json({ error: 'mode must be one of auto, session, workspace, project, global' }, 400);
    }
    const stored = store.setSessionScope(active.sessionId, mode);
    // Say what the choice resolves to, so a person who picked "project" on a directory that
    // is not inside one is told, instead of the wrong scope being applied silently.
    const scopes = resolveScopes({
      sessionId: active.sessionId,
      cwd: active.cwd,
      sessionIds: typeof sessionDescendants === 'function' ? sessionDescendants(active.sessionId) : undefined,
    });
    const chosen = effectiveWriteScope(scopes, {
      override: stored,
      configured: config.defaultScope,
    });
    return json({
      sessionId: active.sessionId,
      mode: chosen.mode,
      override: stored ?? null,
      effective: chosen.scope,
      reason: chosen.reason,
      projectRootFound: scopes.projectRootFound,
    });
  });

  // What one chat actually sees is a *subset* of every stored scope, so the
  // preview must say which subset it rendered. `?cwd=` / `?session=` let the
  // panel ask "what does this conversation get" instead of "what exists".
  route('/api/loci/preview', ['GET'], async (request) => {
    const url = new URL(request.url);
    const cwd = url.searchParams.get('cwd') ?? undefined;
    const sessionId = url.searchParams.get('session') ?? undefined;
    const scoped = cwd !== undefined || sessionId !== undefined;
    const resolved = scoped
      ? resolveScopes({
          cwd,
          sessionId,
          sessionIds: typeof sessionDescendants === 'function' && sessionId !== undefined ? sessionDescendants(sessionId) : undefined,
        })
      : undefined;
    // `resolveScopes` returns `{session, workspace, project, global, labels, cwd,
    // projectRoot}` — there is no `readKeys` and no `label`, so this route threw
    // "Cannot read properties of undefined (reading 'length')" whenever a caller supplied
    // `?cwd=`. The panel never does, which is why it survived: a latent 400 on the one
    // endpoint that answers "what does this conversation get".
    const scopeKeys = scoped ? readScopeKeys(resolved, { includeGlobal: config.includeGlobal !== false }) : store.allScopeKeys();
    const scopeLabel = scoped
      ? [resolved.labels.workspace, resolved.labels.project].filter((value, index, all) => all.indexOf(value) === index).join(' / ')
      : `all ${scopeKeys.length} stored scope(s)`;
    return json({
      ...renderIndexBody({
        store,
        scopeKeys,
        scopeLabel,
        // `config` here is the effective-config *object* (index.js), so the
        // renderer gets a reader over it.
        config: (key) => config[key],
        now: typeof store.now === 'function' ? store.now() : Date.now(),
      }),
      scopeKeys,
      scopeLabel,
      // An empty body is a legitimate state (mode `off` renders nothing at all), and a page that cannot say which state it is showing
      // is indistinguishable from a broken one.
      surface: { sectionMaxBytes: config.sectionMaxBytes, recallMode: config.recallMode },
    });
  });

  // The sidebar mirror reads this: what changed, newest first, plus the two
  // counters the compact card shows. It carries ids and titles, never bodies.
  // The two pictures on the Stats tab: where memory came from (the provenance tree) and how it is distributed (regions and
  // ages). One request because they are read together and neither is worth a round trip on its own.
  route('/api/loci/space', ['GET'], async () => {
    const tree = store.provenanceTree({ sessionParent, sessionTitle });
    return json({ tree, shape: store.spaceShape(), generatedAt: Date.now() });
  });

  // Empirical-prior v0 procedure tree: a read-only grouping of active procedures by goal, with branches and
  // interchangeable outcomes. Every procedure keeps its existing row; no schema or write path changes here.
  route('/api/loci/procedure-tree', ['GET'], async (request) => {
    const url = new URL(request.url);
    const scope = url.searchParams.get('scope') ?? undefined;
    const scopeKeys = adminScopeKeys(store, scope);
    return json({ forest: readProcedureForest(store.db, { scopeKeys, now: typeof store.now === 'function' ? store.now() : Date.now() }), generatedAt: Date.now() });
  });

  // verifyCmd preview (RFC §8.2 "preview" stage): static classification/risk hints only. NEVER executes a command.
  route('/api/loci/verify-preview', ['GET'], async (request) => {
    const url = new URL(request.url);
    const scopeKeys = adminScopeKeys(store, url.searchParams.get('scope') ?? undefined);
    if (scopeKeys.length === 0) return json({ preview: buildVerifyPreview([]), generatedAt: Date.now() });
    const previewNow = typeof store.now === 'function' ? store.now() : Date.now();
    const rows = store.db
      .prepare(
        `SELECT id, title, verify_cmd FROM memory
         WHERE class = 'procedure' AND status = 'active' AND (valid_to IS NULL OR valid_to > ?) AND valid_from <= ?
           AND archived_at IS NULL AND deleted_at IS NULL
           AND COALESCE(flags, '[]') NOT LIKE '%"instruction-like"%'
           AND COALESCE(flags, '[]') NOT LIKE '%"index-echo"%'
           AND scope_key IN (${scopeKeys.map(() => '?').join(', ')})
         ORDER BY ord ASC`,
      )
      .all(previewNow, previewNow, ...scopeKeys);
    return json({ preview: buildVerifyPreview(rows), generatedAt: Date.now() });
  });

  route('/api/loci/activity', ['GET'], async (request) => {
    const url = new URL(request.url);
    const limit = queryWhole(url, 'limit', 40, 1, 200);
    const since = Number(url.searchParams.get('since') ?? '');
    return json(buildActivity(store, { limit, since: Number.isFinite(since) ? since : undefined }));
  });

  // What the sidebar card shows: the few things currently understood, as notes.
  // Scoped to the conversation's read set when the caller says which one, so the
  // card answers "what does *this* project's agent know", not "what exists".
  route('/api/loci/knowledge', ['GET'], async (request) => {
    const url = new URL(request.url);
    const cwd = url.searchParams.get('cwd') ?? undefined;
    const sessionId = url.searchParams.get('session') ?? undefined;
    const limit = queryWhole(url, 'limit', 4, 1, 20);
    // No explicit scope: describe the conversation the agent is currently in, which the
    // store derives from the last prompt assembly. `?all=1` keeps the admin view.
    const scopeKeys =
      url.searchParams.get('all') === '1'
        ? store.allScopeKeys()
        : cwd === undefined && sessionId === undefined
          ? store.activeScopeKeys()
          : readSetFor({ cwd, sessionId });
    return json(buildKnowledge(store, { limit, scopeKeys }));
  });

  // Version badge + update hint. The default answer is **cache only**: opening
  // the panel never contacts the registry, because the privacy page says the
  // plugin makes no network call unless the user configures one. `?refresh=1`
  // (the explicit press) is the only path that fetches.
  route('/api/loci/update', ['GET'], async (request) => {
    const url = new URL(request.url);
    const refresh = url.searchParams.get('refresh') === '1';
    if (deps.updates === undefined || config.updateCheck === false) return json(installedOnly(deps.version));
    if (!refresh) return json(deps.updates.cachedOrInstalled());
    return json(await deps.updates.check({ force: true }));
  });

  route('/api/loci/version', ['GET'], async () => json({ version: deps.version ?? '0.0.0' }));

  route('/api/loci/list', ['GET'], async (request) => {
    const url = new URL(request.url);
    const query = url.searchParams.get('q') ?? '';
    const scopeKeys = adminScopeKeys(store, url.searchParams.get('scope'));
    const status = url.searchParams.get('status');
    const statuses = status === 'any' || status === null
      ? ['active']
      : status.split(',').filter(Boolean);
    // Accept both spellings. The panel sent `kinds=` while this read `kind=`, so the
    // review tab's "only injectable kinds" filter was a no-op: every session summary
    // showed up in a queue that was designed to exclude them. A silently ignored query
    // parameter is the kind of bug that only shows up as "the list is full of noise".
    const kindParam = url.searchParams.get('kinds') ?? url.searchParams.get('kind');
    const kinds = kindParam === null || kindParam === 'all' ? undefined : kindParam.split(',').map((entry) => entry.trim()).filter(Boolean);
    // One strict ISO 8601 parser for every door (asof.js): bare date = midnight UTC, offset-less timestamp = UTC,
    // impossible dates refused. Refused rather than ignored when unparseable, because answering "now" to a question
    // about the past is the worst available failure.
    const asOfText = url.searchParams.get('asOf');
    let asOf;
    if (asOfText !== null && asOfText.length > 0) {
      try {
        asOf = parseAsOfInstant(asOfText);
      } catch {
        return json({ error: 'asOf must be an ISO 8601 date or timestamp' }, 400);
      }
    }
    if (query.trim().length > 0) {
      // 8.6.187: adminScopeKeys returns [] when the requested scope kind has no stored key (for example
      // scope=session on a store holding only workspace entries). The empty-query branch below goes through
      // store.list({ scopeKeys: [] }), which is closed. The query branch used to pass that empty array to
      // search(), where an empty array meant "no legacy scope filter" (the whole tree, kept for within/excluding
      // callers) and leaked other scopes; this guard closed the route. Since 8.6.190 search() itself treats an
      // explicitly supplied empty scopeKeys array as closed (omitting it remains the whole-tree default). The guard
      // stays to keep the response shape and cursor errors unchanged.
      const limit = queryWhole(url, 'limit', 20, 1, 50);
      if (scopeKeys.length === 0) {
        const empty = {
          total: 0,
          matchedTotal: 0,
          partial: false,
          returned: 0,
          limit,
          hasMore: false,
          cursor: null,
          channels: [],
          tookMs: 0,
          hits: [],
        };
        const rawCursor = url.searchParams.get('cursor') ?? undefined;
        if (rawCursor !== undefined) {
          return json({ ...empty, error: decodeCursor(rawCursor) === undefined ? 'cursor-invalid' : 'cursor-mismatch' });
        }
        return json(empty);
      }
      const result = await search(store, {
        query,
        scopeKeys,
        statuses,
        kinds,
        asOf,
        limit,
        cursor: url.searchParams.get('cursor') ?? undefined,
        detail: 'snippet',
        channel: store.embedding,
      });
      return json(result);
    }
    const offset = queryWhole(url, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    // An index without a query is still a question about which world is being listed: with `asOf` it must list the rows
    // that were current then (store.list uses the same temporal predicate and deleted-gap exclusion as search), not the
    // present head with a past timestamp attached (review finding F9: the empty-query branch used to ignore asOf).
    // 8.6.198 (round 251): `live=1` restricts the empty-query listing to entries the index would name (not archived,
    // not quarantined, not deleted). The panel's Index → Entries switch asks for it; without the parameter the
    // administrative listing keeps every active head as before. 8.6.234 (round 289): combined with `asOf`, the
    // restriction is evaluated at that instant (store.list follows search's as-of archive gap predicate), so an entry
    // archived or deleted later still appears in the listing of the past.
    const liveOnly = url.searchParams.get('live') === '1';
    const result = store.list({ scopeKeys, statuses, kinds, limit: PANEL_PAGE, offset, asOf, live: liveOnly });
    return json({ ...result, offset, limit: PANEL_PAGE, hasMore: offset + result.items.length < result.total });
  });

  route('/api/loci/item', ['GET'], async (request) => {
    const url = new URL(request.url);
    const id = url.searchParams.get('id');
    if (id === null) return json({ error: 'id is required' }, 400);
    const includeHistory = url.searchParams.get('history') !== '0';
    const payload = store.get(id, { includeHistory });
    // The detail view lists every property the API returns, so the budget is added here rather than being recomputed in
    // the panel. 8.6.84: the budget/p now come straight from the same muPositions() row the panel card and CLI `show`
    // read (one evaluation, one parameter set from store.budgetParameters()); the route no longer rebuilds the
    // parameter object from its own copy of config. A head that is not on the axis (soft-deleted) keeps the old
    // shape: p null and a budget measured at the entrance, from store.budgetParameters().
    const position = store.muPositions().entries.find((row) => row.id === id);
    const entry = payload?.entry;
    if (entry !== undefined && entry !== null) {
      const budget =
        position?.budget ??
        budgetFor({ bytes: utf8Bytes(entry.body), p: undefined, class: entry.class }, store.budgetParameters());
      payload.entry = { ...entry, p: position?.p ?? null, budget };
    }
    return json(payload);
  });

  route('/api/loci/write', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const body = parsed.value;
    const scopes = panelScopes(body);
    const scopeKind = ['session', 'workspace', 'project', 'global'].includes(body.scope) ? body.scope : 'workspace';
    const selected = { scope: scopeKind, key: scopes[scopeKind], label: scopes.labels[scopeKind] };
    const common = {
      scope: selected.scope,
      scopeKey: selected.key,
      scopeLabel: selected.label,
      title: String(body.title ?? ''),
      body: String(body.body ?? ''),
      tags: Array.isArray(body.tags) ? body.tags : [],
      entities: Array.isArray(body.entities) ? body.entities : [],
      trustSource: 'user',
      evidence: body.evidence ?? {},
      validFrom: Number.isFinite(body.validFrom) ? body.validFrom : undefined,
      validTo: Number.isFinite(body.validTo) ? body.validTo : undefined,
      pinned: body.pinned === true,
      force: body.force === true,
    };
    // No `status` passthrough, on purpose.
    //
    // The store derives trust from `trustSource` and the content, and passing a
    // caller-supplied status here did two bad things: it let any same-origin script
    // assert a status directly, and `?? 'active'` skipped the instruction-like
    // quarantine, so a panel write of instruction-shaped text landed as verified
    // instead of disputed. `trustSource: 'user'` above already means "a person
    // asserted this", which is what made the entry verified in the first place.
    if (typeof body.id === 'string' && body.id.length > 0) {
      return json(store.update(body.id, {
        ...common,
        expectedRevision: Number.isSafeInteger(body.expectedRevision) ? body.expectedRevision : undefined,
      }));
    }
    return json(store.write(common));
  });

  route('/api/loci/verify', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const { id, status } = parsed.value;
    if (typeof id !== 'string') return json({ error: 'id is required' }, 400);
    if (status === 'pin' || status === 'unpin') return json({ entry: store.setPinned(id, status === 'pin', 'panel') });
    // 8.6.44 (round 86): this fallback used to call `store.setTrust(...)`, a method that no longer exists. Any status
    // other than pin/unpin threw inside the route() wrapper, which caught it and returned an accidental 400 whose
    // message was the internal `store.setTrust is not a function` (not a 500 — corrected per reviewer-r87 N3). The
    // panel only sends pin/unpin (the old trust statuses were retired with the trust model); answer with a deliberate,
    // readable 400 instead.
    return json({ error: 'status must be pin or unpin' }, 400);
  });

  // Archive is the third answer beside keep and delete: the memory is still true, and the person does not want it
  // turning up. The panel needs both halves — the list of what is shelved, and the switch to put something back.
  // The list is paged like the main one: a fixed 200-row ceiling silently hid everything older than the 200 most
  // recently archived, and a person reviewing what they shelved has no way to know a cut happened.
  route('/api/loci/archived', ['GET'], async (request) => {
    const url = new URL(request.url ?? '/', 'http://localhost');
    const offset = queryWhole(url, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
    const result = store.archivedEntries({ limit: PANEL_PAGE, offset });
    // The panel has always described its Archive tab as "things you set aside, and entries the store quarantined", but
    // this response only carried the archived half, so quarantined entries were never listed anywhere for a person.
    // Additive key: existing consumers read `entries` / `total` exactly as before (8.6.13).
    const quarantined = store.quarantinedEntries({ scopeKeys: store.allScopeKeys(), limit: PANEL_PAGE, offset });
    return json({ ...result, quarantined, offset, limit: PANEL_PAGE, hasMore: offset + result.entries.length < result.total });
  });

  route('/api/loci/archive', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const { id, archived, reason } = parsed.value;
    if (typeof id !== 'string') return json({ error: 'id is required' }, 400);
    return json({ entry: store.archive(id, archived !== false, { actor: 'panel', reason }) });
  });

  // Lifting the safety gate is a person's decision. The gate flags are written by the sanitiser when text reads like an
  // order to a model or an echo of the stored index; a false positive must not be permanent, so the panel's Archive tab
  // offers this explicit release (two clicks: the button then the confirmation). Only the two gate flags are cleared;
  // no model-facing tool reaches this route, and a later edit is sanitised again.
  route('/api/loci/release-quarantine', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const rawId = parsed.value.id;
    const id = typeof rawId === 'string' ? rawId.trim() : rawId;
    const { reason } = parsed.value;
    if (typeof id !== 'string' || id.length === 0) return json({ error: 'id is required' }, 400);
    return json({ entry: store.releaseQuarantine(id, { actor: 'panel', reason }) });
  });

  route('/api/loci/delete', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const { id, mode, reason, confirm } = parsed.value;
    if (typeof id !== 'string') return json({ error: 'id is required' }, 400);
    return json(store.forget(id, { mode: mode ?? 'soft', reason, confirm, actor: 'panel' }));
  });

  // "Forget everything" is a privacy operation, not a bulk edit: the body must
  // echo the confirmation phrase, and hard deletion still needs allowHardDelete.
  // Fold near-duplicates into one entry. The sources are superseded, never
  // deleted, so the decision stays reviewable.
  route('/api/loci/merge', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const { targetId, sourceIds, title, body } = parsed.value;
    if (typeof targetId !== 'string') return json({ error: 'targetId is required' }, 400);
    if (!Array.isArray(sourceIds) || sourceIds.length === 0) return json({ error: 'sourceIds is required' }, 400);
    try {
      const result = store.merge({
        targetId,
        sourceIds: sourceIds.filter((value) => typeof value === 'string'),
        title: typeof title === 'string' ? title : undefined,
        body: typeof body === 'string' ? body : undefined,
        actor: 'panel',
        reason: 'merged in panel',
      });
      return json({ entry: result.entry, merged: result.merged, revision: result.revision });
    } catch (error) {
      return json({ error: String(error?.message ?? error) }, 400);
    }
  });

  // Empirical-prior boundary algebra v0: explicit caller-driven operations over boundary rows. The payload is
  // passed straight to the Store primitives; semantic content (new constraints/bodies) is always caller-supplied.
  route('/api/loci/boundary-op', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error) return parsed.error;
    const { op, ...input } = parsed.value;
    if (!BOUNDARY_OPERATIONS.includes(op)) return json({ error: `op must be one of ${BOUNDARY_OPERATIONS.join(', ')}` }, 400);
    try {
      const result = applyBoundaryOperation(store, op, input);
      // The same public envelope the CLI `boundary-op --json` prints (8.6.31): merge sources are superseded (archived
      // is empty for merge), synthesize reports its new id under created, entry/entries are boundaryView shapes.
      return json(boundaryOperationEnvelope(result));
    } catch (error) {
      return json({ error: error?.message ?? String(error) }, 400);
    }
  });

  route('/api/loci/forget-all', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const { confirm, mode, scopeKey, reason } = parsed.value;
    try {
      return json(
        store.forgetAll({
          confirm,
          mode: mode === 'purge' ? 'purge' : 'soft',
          scopeKey: typeof scopeKey === 'string' ? scopeKey : undefined,
          reason: typeof reason === 'string' ? reason : 'forget all',
          actor: 'panel',
        }),
      );
    } catch (error) {
      return json({ error: String(error?.message ?? error) }, 400);
    }
  });
  // Import from another memory plugin's on-disk format. Everything lands as a
  // candidate: another plugin's trust level is not evidence for this store.
  route('/api/loci/import-peer', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    const { from, dir, dryRun } = parsed.value;
    try {
      const result = importPeer(store, { from, dir, dryRun: dryRun === true });
      return json(result);
    } catch (error) {
      return json({ error: String(error?.message ?? error) }, 400);
    }
  });

  route('/api/loci/export', ['POST'], async (request) => {    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    if (parsed.value.action === 'import') {
      // 8.6.144: a refused or missing directory used to escape this route as a thrown error (or, for a missing
      // directory inside the data root, as a false success); report it like /api/loci/import-peer does.
      try {
        const result = importMarkdown(store, paths, {
          dir: typeof parsed.value.dir === 'string' ? parsed.value.dir : undefined,
          scopeKey: `workspace:${(parsed.value.scopeLabel ?? 'imported').replace(/[^A-Za-z0-9._-]+/g, '_')}`,
          scopeLabel: String(parsed.value.scopeLabel ?? 'imported'),
        });
        return json(result);
      } catch (error) {
        return json({ error: String(error?.message ?? error) }, 400);
      }
    }
    // 8.6.145: report a refused/blocked export directory as 400 {error} like the import branch above.
    try {
      return json(exportMarkdown(store, paths));
    } catch (error) {
      return json({ error: String(error?.message ?? error) }, 400);
    }
  });

  route('/api/loci/audit', ['GET'], async (request) => {
    const url = new URL(request.url);
    const limit = queryWhole(url, 'limit', 200, 1, 500);
    return json({ events: store.auditTail(limit) });
  });

  // The settings page needs the *effective* values, including defaults, not the
  // raw row from the profile (which usually has none of these keys).
  route('/api/loci/config', ['GET'], async () => json({ config: { ...config } }));

  // Companion discovery: the fallback card offers to install dsh-panel-dock. This route
  // is the only place an install can be triggered from, and it runs only when the person
  // presses the dialog's button — nothing installs silently. The target is pinned to an
  // exact release and a newer installed copy is never downgraded.
  route('/api/loci/install-panel-dock', ['POST'], async (request) => {
    const parsed = await readJson(request);
    if (parsed.error !== undefined) return parsed.error;
    let pluginManager;
    try {
      pluginManager = ctx.get('pluginManager');
    } catch {
      pluginManager = undefined;
    }
    if (pluginManager === undefined || typeof pluginManager.installBundle !== 'function') {
      return json(
        {
          ok: false,
          code: 'PANEL_DOCK_INSTALL_UNAVAILABLE',
          message: 'No plugin manager is available in this profile; install dsh-panel-dock manually (Settings → Plugins → Install bundle → dsh-panel-dock).',
          spec: PANEL_DOCK_SPEC,
        },
        409,
      );
    }
    const installedVersion = readInstalledVersion(panelDockModulesDir());
    if (!needsInstall(installedVersion)) {
      log?.info?.(`loci: panel-dock already installed (${installedVersion}); nothing to do`);
      return json({
        ok: true,
        spec: PANEL_DOCK_SPEC,
        installedVersion,
        targetVersion: PANEL_DOCK_VERSION,
        application: 'up-to-date',
        reload: false,
      });
    }
    let install;
    try {
      install = await pluginManager.installBundle(PANEL_DOCK_SPEC, { enabled: true, saveExact: true });
    } catch (error) {
      return json(
        { ok: false, code: 'PANEL_DOCK_INSTALL_FAILED', message: String(error?.message ?? error), spec: PANEL_DOCK_SPEC },
        502,
      );
    }
    const applied = install?.ok !== false && install?.application !== 'failed';
    log?.info?.(
      `loci: panel-dock install spec=${PANEL_DOCK_SPEC} application=${install?.application ?? 'unknown'} ok=${applied}`,
    );
    return json(
      {
        ok: applied,
        spec: PANEL_DOCK_SPEC,
        installedVersion,
        targetVersion: PANEL_DOCK_VERSION,
        application: install?.application ?? (applied ? 'applied' : 'failed'),
        message: install?.error?.message ?? install?.message ?? install?.error?.code,
        reload: applied,
      },
      applied ? 200 : 502,
    );
  });

  return () => {
    for (const dispose of disposers) dispose();
  };
}

/** The answer when no checker is wired: the installed version, nothing else. */
function installedOnly(version) {
  return {
    version: version ?? '0.0.0',
    latestVersion: null,
    updateAvailable: false,
    checkedAt: null,
    status: 'idle',
    // The card shows a "check" button; without this flag a disabled check looks
    // broken ("nothing happens") instead of switched off.
    checkEnabled: false,
  };
}

export { json, readJson, adminScopeKeys, readScopeKeys };

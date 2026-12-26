/**
 * Plugin configuration: defaults, the Schemastery schema the Loader validates,
 * and the one reader every consumer uses.
 *
 * Two shapes reach `apply`:
 * - an ordinary value, for a field that may only change on restart;
 * - a live `{ get() }` reference, for a field declared `.volatile()`.
 * `cfgValue()` answers both, so a field may be promoted to volatile later
 * without touching a single read site.
 * @module dsh-loci/config
 */

/**
 * Resolve Schemastery without making it a hard activation dependency: a host
 * that cannot resolve the peer still boots the plugin with our defaults and
 * no Config schema (the Loader then passes the raw row config through).
 */
import { MU_USE_WEIGHT } from './store/mu.js';
import { numericInput } from './numeric.js';

let z = null;
try {
  const mod = await import('@deepseek-ai/schemastery');
  z = mod?.default ?? mod;
} catch {
  z = null;
}

/** Marker so the loader/diagnostics can tell "no schema" from "empty schema". */
export const HAS_CONFIG_SCHEMA = z !== null && typeof z?.object === 'function';

/** Every tunable, with the value used when a row (or a broken row) omits it. */
export const DEFAULTS = Object.freeze({
  /** Explicit Harness home override; empty means `$DSH_HOME` then `~/.dsh`. */
  home: '',
  /**
   * Scope a `loci_write` without an explicit scope lands in.
   *
   * `auto` is the default and means "the project if this directory really is inside one,
   * otherwise this conversation". It used to be `workspace`, which is right only when one
   * directory holds one project; on a directory that carries several independent repositories
   * every session reports the same cwd, so `workspace` merged them into one bucket and put one
   * product's rules in front of another product's session.
   */
  defaultScope: 'auto',
  /**
   * Hard byte budget for the whole injected section (header + rules + index).
   * Calibrated on a real Host: a 5,039-byte mixed-CJK section measured ~2,100
   * input tokens, so 3,584 bytes lands under the 1.5k-token steady-state budget
   * while the 16,384-byte ceiling stays under the 4k hard cap.
   */
  sectionMaxBytes: 3584,
  /** Byte ceiling for the rules block inside that budget. */
  rulesMaxBytes: 1024,
  /**
   * The byte budget for a single memory, as a function of its axis position. See `budget.js`.
   *
   * These are **uncalibrated** — the same status as `axisEntranceDepth` — and they are configuration precisely so that calibration is a
   * settings change rather than a code change. 1500 B is roughly 500 CJK characters: one idea, stated fully. The floor of 420 B is
   * roughly 140 characters: short, but still able to hold the meaning, because compression is meant to shorten a memory, not to
   * hollow it out.
   */
  /**
   * Fill in session-title snapshots for memories recorded before the title service was wired.
   *
   * Quiet by design: it only ever fills empty values, never overwrites a stored title (a rename later must not rewrite history), and it
   * runs in the background at activation and every few hours. A person never has to ask for it.
   */
  sessionTitleBackfill: true,
  // Empirical prior v0 (2026-12-20), fitted to the 228 live entries observed on 2026-12-19. See budget.js for why
  // the raw-fit floors were raised; these are explicitly provisional configuration, not calibrated constants.
  budgetAnchorBytes: 1850,
  budgetFloorBytes: 400,
  /** Floors per class: a boundary is a sentence, a procedure carries steps and a verify command. */
  budgetFloorBoundary: 300,
  budgetFloorEpisode: 400,
  budgetFloorProcedure: 500,
  budgetHardRatio: 4 / 3,
  budgetDecay: 349,
  /** Most index lines rendered, independent of the byte budget. */
  indexMaxEntries: 200,
  /**
   * How many clock events the Stats timeline keeps.
   *
   * The timeline used to hard-code 20 rows, which meant the axis could only speak about the last few minutes of a store that had been
   * alive for days — and the tree↔axis link could not reach any memory older than that window. 240 steps is long enough to show a
   * session's whole arc without turning the payload into a history dump; it is configuration because the right number depends on how
   * fast this store's clock moves.
   */
  clockHistory: 240,
  /** Longest single index line (title is clipped to fit). */
  indexLineMaxChars: 120,
    /**
   * What the plugin puts into the prompt without being asked.
   *
   * `off` (the shipped default) — inject nothing. This is the v8 boundary: the model retrieves with
   *   `loci_recall` when it needs memory, and an installed store puts nothing about it in a prompt unasked.
   *   See CHANGELOG 8.0 "The plugin no longer injects anything" and docs/ARCHITECTURE.md ("不自动向提示词注入").
   * `index` — opt-in: one static index section, byte-stable while the store is unchanged, mounted through
   *   `ctx.systemPrompt.section`. It is a static listing, **not** per-question recall; retrieval stays a tool.
   *   Turning it on reverses the default boundary, so it is configuration rather than behaviour.
   *
   * `slice` is gone (v8): the per-turn retrieval that injected a synthetic user message measured a 90% step
   *   change rate and destroyed the prompt prefix cache.
   *
   * (This comment previously claimed "Default is `index`"; the value below was already `off` and the
   *  authoritative docs agree with the value, so the comment was the stale part.)
   */
  recallMode: 'off',
  /**
   * Whether a missed retrieval may be rescued by asking a model for other words.
   *
   * `on-miss` (default): when the synchronous slice found nothing, one model call turns the
   * question into a few alternative phrasings and searches again. Measured reason: about 40% of
   * reworded questions miss at 600 entries and no admission threshold fixes it, because the two
   * strings share a single token. A tokenizer cannot bridge that; a model can.
   *
   * `off`: no model call on a miss. Nothing else changes.
   */
  /**
   * Who decides what to remember.
   *
   * `off` keeps the rule extractor as the only writer. `session-end` runs one curation pass when
   * a conversation is disposed: the transcript goes to a model, the model returns strict JSON,
   * and the reply is validated before anything is written.
   *
   * On by default since 4.4.0. The rule extractor measures 100% precision and 50% recall — it is
   * a good filter and a bad judge — so leaving it as the only writer means half of what a careful
   * reader would keep is never recorded. The cost is one model call per finished conversation,
   * and the pass spends nothing when there is nothing to read.
   */
  /** Byte ceiling for that assist block. */
  /** 'rules' | 'off' — deterministic durable-fact capture at turn end. */
  /**
   * Unused since v8 removed automatic capture and the trust grades. Kept only so an existing profile's config row does not fail schema
   * validation; nothing reads it. Do not describe it as a working setting.
   */
  autoVerifyCaptured: true,
  /**
   * Trust a conversation-scoped memory without a person signing it off.
   *
   * Approval exists for memory that crosses a boundary: once an entry is in the project or the
   * workspace, a wrong one follows every other conversation into its prompt. Inside the
   * conversation it came from, the blast radius is that conversation, so the click adds no
   * information — and demanding it is what froze the product: on the live store thirteen
   * captured candidates could never be reviewed, so nothing was ever promoted and exactly one
   * entry ever reached a prompt.
   *
   * Promotion out of the conversation still requires approval, by construction: changing scope
   * re-opens verification on the next write.
   */
  autoVerifyConversationMemory: true,
  /** Most capture passes per session. */
  /** How long after a completed turn the capture pass runs. */
  /** Longest sentence the statement extractor will keep. */
  /**
   * Write one episodic session summary when a root agent is disposed.
   *
   * Off by default since 4.13.0: the model-driven curator replaced it. A summary was an episodic
   * candidate — never reviewable (episodic is not in REVIEWABLE_KINDS) and never injectable (only
   * verified entries are) — so it accumulated rows that could not act. Measured on `invictus`: 40 of
   * 51 stored rows were summaries, and five more appeared within a minute of a full reset.
   *
   * Turning it on is still supported for the case it serves: a chronological record of what happened
   * in a session, read in the panel rather than injected.
   */
  /**
   * 'off' | 'on' | 'turn' | 'session' — background extraction of preferences stated
   * in passing. 'on' and 'turn' mean one pass per turn (noisy: one proposal per
   * turn becomes a review chore). 'session' means one digest when the session ends,
   * which is the mode a heavy user asked for: five proposals, one sitting.
   */
  /** How many candidates one session-end digest may propose. */
  /** Hard cap on extraction calls per hour; exhausting it is silent. */
  /** How many candidates one extraction run may write. */
  /** Wall-clock budget for one model call. */
  /** 'sweep' | 'off' — periodic TTL/merge/reindex maintenance. */
  maintenanceMode: 'sweep',
  /** Hours between maintenance sweeps. */
  maintenanceIntervalHours: 6,
  /** Rotate audit.jsonl at this size. */
  auditMaxBytes: 8388608,
  /** Retained audit generations. */
  auditKeep: 5,
  /** Bigram Jaccard at which a write reports a possible duplicate. */
  dedupeSimilarity: 0.8,
  /**
   * Who this store belongs to.
   *
   * The one provenance node that must be configured, because it is the only fact that can join two machines into one
   * tree: no local hardware detail can tell you that the laptop and the tower belong to the same person. Leave it empty
   * and the store is `user:local` — honest about not knowing, rather than pretending, and safe, because two machines
   * with unrelated ids never merge by accident.
   *
   * Set the same value on every device you want to share memory with.
   */
  userUid: '',
  /** What to call that person in the tree. Display only; the uid is what identifies. */
  userName: '',
  /** 'redact' | 'reject' — what a high-confidence secret pattern does on write. */
  secretPolicy: 'redact',
  /** 'off' | 'http' — optional embedding channel. */
  vectorMode: 'off',
  vectorEndpoint: '',
  vectorModel: '',
  vectorTimeoutMs: 3000,
  /** Cosine floor for a vector-only hit. */
  vectorMinScore: 0.55,
  /** Default page size for `loci_search`. */
  searchLimitDefault: 10,
  /** Largest accepted page size. */
  searchLimitMax: 50,
  /** Include `global` scope in a search whose scope is not explicit. */
  includeGlobal: true,
  /**
   * Days an unreviewed candidate survives before maintenance archives it.
   *
   * **`0` by default since 5.0.0, and it should stay 0.** Memory must not expire because a calendar
   * advanced: a quarterly rule that went unrecalled for two months was being deleted for being "old"
   * when it was merely unused. Age is measured in memory units now (`muRetireAfter`).
   *
   * The key is kept so existing profiles that set it do not fail to load; it is deliberately not
   * consulted unless non-zero, and CHANGELOG marks it deprecated.
   */
  /** Days a `working` entry survives. `0` by default since 5.0.0 — see `candidateTtlDays`. */
  /**
   * Weight of the growth component in one memory unit: `log(wAdd*add + wUse*use + 1)`.
   *
   * Both weights default to 1 because the counter only ever reports *distances*, and a uniform scale
   * changes every distance by the same factor. They are configuration so the balance between "how much
   * talking" and "how much learning" advances the clock can be adjusted — and it is an uncalibrated
   * choice until a real distribution has been measured.
   */
  muAddWeight: 1,
  /**
   * Weight of the activity component.
   *
   * **0.002, not 1.** `docs/MU-DRIVER.md` §3 argues that an injection is a very weak signal: it means the prompt
   * was assembled with this entry in it, which is the machinery running, not the agent's understanding moving.
   * Leaving this at 1 kept the old behaviour in force through the config default — each injection advanced the
   * clock by `log(5) ≈ 1.61` because four entries went into the prompt, which is exactly the failure the new
   * driver was introduced to remove. Measured: 19 injections in one hour moved the clock 30 μ.
   */
  muUseWeight: MU_USE_WEIGHT,
  /**
   * Retire an entry once it is this many memory units from the working set. `0` disables retirement.
   *
   * Left at 0 on purpose, and **not** derived from the observed distance distribution. A threshold read
   * off the current tail retires the tail, which recomputes the tail, which retires more — a ratchet
   * that empties the store one quantile at a time. Retirement needs a criterion from *use* (or from an
   * operator decision), not from distance.
   */
  muRetireAfter: 0,
  /**
   * Where the four distance bands sit: `'auto'` derives them from the observed distribution, `'fixed'`
   * uses the 5 / 50 / 500 hypotheses.
   *
   * `auto` is the default because the right numbers depend on how fast this store's clock moves, which
   * is a property of how the person works rather than of the plugin. It falls back to the fixed edges
   * below twenty samples, where a percentile describes the sample rather than the distribution.
   * Entries with no μ history (`mu_touched = 0`) are excluded from the derivation — they sit at
   * `p = muNow` and would otherwise dominate the high percentiles while saying nothing about age.
   */
  /** Allow `op:'purge'` to physically delete revisions. */
  allowHardDelete: false,
  /**
   * Ask the registry for a newer version when the card is opened.
   *
   * Off by default: the whole product claims "no network unless you opt in", and a
   * default-on version check made that sentence false. A reviewer caught it, and the
   * claim is worth more than the convenience — turning this on is one click in
   * Settings, and the request carries nothing about memory.
   */
  updateCheck: false,
  /** Registry used by that check; point it at a mirror when npmjs.org is slow. */
  updateRegistry: 'https://registry.npmjs.org',
  /**
   * Register `loci_answer_eval` for the model.
   *
   * Off by default: it is a measurement tool, it spends six model calls per run, and a
   * model doing a task should not be carrying that schema on every turn. It is the only
   * place the "memory improves answers" claim can be measured, though — the Host's model
   * route is not reachable from a child process, so the CLI cannot run it — and leaving
   * it permanently unregistered made the claim unmeasurable in practice. Turning it on
   * is a config edit; turn it back off when the measurement is done.
   */
  answerEval: false,
  /** 'error' | 'info' | 'debug'. */
});

/**
 * Allowed values, kept next to the defaults so the schema and the runtime
 * guards cannot drift apart.
 */
export const ENUMS = Object.freeze({
  defaultScope: ['auto', 'session', 'workspace', 'project', 'global'],
  recallMode: ['off', 'index'],
  /**
   * When a model decides what to remember, instead of a regular expression deciding it.
   *
   * `off` keeps the rule extractor as the only writer. `session-end` runs one curation pass when
   * a conversation is disposed: the transcript goes to a model, the model returns strict JSON,
   * and the reply is validated here before anything is written.
   *
   * Off by default until the transport that reaches a model has been exercised in a real Host;
   * turning it on is a config change, not a code change.
   */
  maintenanceMode: ['sweep', 'off'],
  secretPolicy: ['redact', 'reject'],
  vectorMode: ['off', 'http'],
});

function buildSchema() {
  return z.object({
    home: z.string().default(DEFAULTS.home),
    defaultScope: z.union(ENUMS.defaultScope).default(DEFAULTS.defaultScope).volatile(),
    sectionMaxBytes: z.number().step(1).min(1024).max(16384).default(DEFAULTS.sectionMaxBytes).volatile(),
    rulesMaxBytes: z.number().step(1).min(0).max(8192).default(DEFAULTS.rulesMaxBytes).volatile(),
    indexMaxEntries: z.number().step(1).min(1).max(2000).default(DEFAULTS.indexMaxEntries).volatile(),
    clockHistory: z.number().step(1).min(20).max(2000).default(DEFAULTS.clockHistory).volatile(),
    indexLineMaxChars: z.number().step(1).min(40).max(400).default(DEFAULTS.indexLineMaxChars).volatile(),
    recallMode: z.union(ENUMS.recallMode).default(DEFAULTS.recallMode).volatile(),
    autoVerifyCaptured: z.boolean().default(DEFAULTS.autoVerifyCaptured).volatile(),
    autoVerifyConversationMemory: z.boolean().default(DEFAULTS.autoVerifyConversationMemory).volatile(),
    maintenanceMode: z.union(ENUMS.maintenanceMode).default(DEFAULTS.maintenanceMode).volatile(),
    maintenanceIntervalHours: z.number().step(0.5).min(0.5).max(168).default(DEFAULTS.maintenanceIntervalHours).volatile(),
    sessionTitleBackfill: z.boolean().default(DEFAULTS.sessionTitleBackfill),
    budgetAnchorBytes: z.number().step(1).min(200).max(20000).default(DEFAULTS.budgetAnchorBytes),
    budgetFloorBytes: z.number().step(1).min(100).max(20000).default(DEFAULTS.budgetFloorBytes),
    budgetFloorBoundary: z.number().step(1).min(100).max(20000).default(DEFAULTS.budgetFloorBoundary),
    budgetFloorEpisode: z.number().step(1).min(100).max(20000).default(DEFAULTS.budgetFloorEpisode),
    budgetFloorProcedure: z.number().step(1).min(100).max(20000).default(DEFAULTS.budgetFloorProcedure),
    budgetHardRatio: z.number().min(1).max(3).default(DEFAULTS.budgetHardRatio),
    budgetDecay: z.number().step(1).min(20).max(5000).default(DEFAULTS.budgetDecay),
    auditMaxBytes: z.number().step(1024).min(65536).max(268435456).default(DEFAULTS.auditMaxBytes),
    auditKeep: z.number().step(1).min(1).max(20).default(DEFAULTS.auditKeep),
    dedupeSimilarity: z.number().min(0.5).max(1).default(DEFAULTS.dedupeSimilarity).volatile(),
    // Restart-scoped, not volatile: changing who the store belongs to rewrites the tree, so it must not happen mid-run.
    userUid: z.string().max(120).default(DEFAULTS.userUid),
    userName: z.string().max(120).default(DEFAULTS.userName),
    secretPolicy: z.union(ENUMS.secretPolicy).default(DEFAULTS.secretPolicy).volatile(),
    vectorMode: z.union(ENUMS.vectorMode).default(DEFAULTS.vectorMode).volatile(),
    vectorEndpoint: z.string().default(DEFAULTS.vectorEndpoint).volatile(),
    vectorModel: z.string().default(DEFAULTS.vectorModel).volatile(),
    vectorTimeoutMs: z.number().step(100).min(500).max(30000).default(DEFAULTS.vectorTimeoutMs).volatile(),
    vectorMinScore: z.number().min(0).max(1).default(DEFAULTS.vectorMinScore).volatile(),
    searchLimitDefault: z.number().step(1).min(1).max(50).default(DEFAULTS.searchLimitDefault).volatile(),
    searchLimitMax: z.number().step(1).min(1).max(50).default(DEFAULTS.searchLimitMax).volatile(),
    includeGlobal: z.boolean().default(DEFAULTS.includeGlobal).volatile(),
    muAddWeight: z.number().min(0).max(100).default(DEFAULTS.muAddWeight).volatile(),
    muUseWeight: z.number().min(0).max(100).default(DEFAULTS.muUseWeight).volatile(),
    muRetireAfter: z.number().min(0).max(1e9).default(DEFAULTS.muRetireAfter).volatile(),
    allowHardDelete: z.boolean().default(DEFAULTS.allowHardDelete),
    updateCheck: z.boolean().default(DEFAULTS.updateCheck).volatile(),
    updateRegistry: z.string().default(DEFAULTS.updateRegistry).volatile(),
  });
}

/**
 * The schema exported to the Loader. `undefined` means this host cannot
 * resolve Schemastery; the row config is then used as-is over {@link DEFAULTS}.
 */
export const Config = HAS_CONFIG_SCHEMA ? buildSchema() : undefined;

/**
 * Read one config field in either shape.
 * @param config - plugin config from `apply`, possibly holding live refs.
 * @param key - field name.
 * @returns the current value, or `undefined` when absent.
 */
export function cfgValue(config, key) {
  const value = config?.[key];
  return value !== null && typeof value === 'object' && typeof value.get === 'function' ? value.get() : value;
}

/**
 * Read one field and coerce it to its declared type, falling back to the
 * default on absence or a bad value. This is the only config reader used by
 * the rest of the plugin.
 *
 * 8.6.131: a numeric field accepts only a finite number or a non-blank numeric string. `Number(raw)` used to turn
 * `true` into 1, `false` / `''` / `'   '` / `[]` into 0 and `[5000]` into 5000, so a malformed config row silently
 * became a different setting instead of falling back to its default (e.g. `sectionMaxBytes: true` → 1 →
 * clamped to 1024 bytes, `indexMaxEntries: true` → 1 line). Booleans, arrays, objects, blank strings, NaN and
 * ±Infinity now return the default. Finite numbers (including 0 and negatives — range clamping stays with the
 * caller) and numeric strings (`'200'`, `' 200 '`, `'1e3'`, `'0x10'`) are unchanged.
 * @param config - plugin config from `apply`.
 * @param key - field name.
 * @returns a value of the default's type.
 */
export function cfg(config, key) {
  const fallback = DEFAULTS[key];
  const raw = cfgValue(config, key);
  if (raw === undefined || raw === null) return fallback;
  if (typeof fallback === 'number') {
    // 8.6.136: the "number or non-blank numeric string, else NaN" part is shared (src/host/numeric.js); the default
    // for anything non-finite stays this file's policy.
    const n = numericInput(raw);
    return Number.isFinite(n) ? n : fallback;
  }
  if (typeof fallback === 'boolean') return raw === true || raw === 'true';
  if (typeof fallback === 'string') {
    const s = String(raw);
    if (ENUMS[key] !== undefined && !ENUMS[key].includes(s)) return fallback;
    return s;
  }
  return raw;
}

/**
 * Project the live config into a plain object of effective values, used by
 * paths, the store, and diagnostics.
 * @param config - plugin config from `apply`.
 * @returns a frozen plain object with every key in {@link DEFAULTS}.
 */
export function effectiveConfig(config) {
  const out = {};
  for (const key of Object.keys(DEFAULTS)) out[key] = cfg(config, key);
  return Object.freeze(out);
}

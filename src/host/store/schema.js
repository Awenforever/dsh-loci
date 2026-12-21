/**
 * The Loci schema, in one place, with the version that guards it.
 *
 * Revision rows are immutable: an edit writes a new `(id, revision)` row and
 * closes the old one with `valid_to` / `superseded_by`. That is what makes
 * "what did we believe last month" answerable without a second history table.
 * @module dsh-loci/store/schema
 */

/** Schema version this build writes and expects. */
export const SCHEMA_VERSION = 23;

/**
 * DDL for the v23 absence-interval history.
 *
 * A soft delete or an archive writes `deleted_at` / `archived_at` on the head row, and restoring or unarchiving used to
 * clear that column — erasing the only record that the entry was absent between the two instants. An as-of query for a
 * moment inside the gap then treated the entry as present all along, simply because it had come back since. From v23
 * the end of an absence first writes the closed interval `[start_at, end_at)` here (kind `deleted` or `archived`), and
 * the as-of predicates exclude a row whose instant falls inside one of its intervals. While an entry is absent right
 * now, its open interval lives in the column as before; the row moves here when the absence ends. An entry can be
 * deleted/restored (or archived/unarchived) several times, so `(id, kind, start_at)` is the key.
 */
export const MEMORY_ABSENCE_DDL = `
CREATE TABLE IF NOT EXISTS memory_absence (
  id       TEXT NOT NULL,
  kind     TEXT NOT NULL CHECK (kind IN ('deleted', 'archived')),
  start_at INTEGER NOT NULL,
  end_at   INTEGER NOT NULL,
  PRIMARY KEY (id, kind, start_at)
);
CREATE INDEX IF NOT EXISTS ix_memory_absence_lookup ON memory_absence (id, kind, start_at, end_at);
`;

/**
 * DDL for the v2 per-entry usage table.
 *
 * Kept as its own constant because two paths must agree on it: a fresh database
 * (via {@link SCHEMA_SQL}) and an existing one (via the v1→v2 migration). A table
 * that only exists on new installs is the classic way a feature "works on my
 * machine".
 */
/**
 * DDL for the v3 lesson fields.
 *
 * A lesson stored as free text is unreadable six months later: you remember the rule
 * but not why it exists. `prevents` is the field that answer lives in, `pattern` and
 * `fix` split the problem from the remedy, and `when_condition` records the situation
 * the lesson was written for — stored, shown, never used to decide injection.
 */
/**
 * The provenance tree, in its own constant so migration 14 can create it on an upgraded database.
 *
 * A new database gets it from `SCHEMA_SQL`; an old one has never seen the table, and a migration that assumed otherwise
 * failed with "no such table: node" the first time it ran against a real v13 file.
 */
export const NODE_DDL = `
CREATE TABLE IF NOT EXISTS node (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('user', 'device', 'agent', 'workspace', 'session', 'client', 'cli')),
  parent_id  TEXT,
  label      TEXT NOT NULL DEFAULT '',
  aliases    TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS ix_node_parent ON node (parent_id);
CREATE INDEX IF NOT EXISTS ix_node_kind   ON node (kind);
`;

export const MEMORY_LESSON_DDL = `
ALTER TABLE memory ADD COLUMN pattern TEXT;
ALTER TABLE memory ADD COLUMN fix TEXT;
ALTER TABLE memory ADD COLUMN prevents TEXT;
ALTER TABLE memory ADD COLUMN when_condition TEXT;
`;

export const MEMORY_USAGE_DDL = `
CREATE TABLE IF NOT EXISTS memory_usage (
  id               TEXT PRIMARY KEY,
  inject_count     INTEGER NOT NULL DEFAULT 0,
  -- v22: times an entry was returned by a recall (the summary was consumed). Separate from read_count (the full text was opened):
  -- "the summary was enough" and "I had to open it" are different answers, and the dead-weight question needs both.
  hit              INTEGER NOT NULL DEFAULT 0,
  read_count       INTEGER NOT NULL DEFAULT 0,
  last_injected_at INTEGER,
  last_read_at     INTEGER,
  -- v21: the μ at which this entry was last *used* (injected into a prompt or read in full), or NULL when it never was.
  -- mu_base cannot answer this: creation writes it too, so "anchor age" cannot tell a memory nobody has touched from one
  -- written this minute. Kept separate instead of derived, because the distinction is the whole point.
  mu_active        REAL,
  -- v7: the clock stamp. Deprecated in v9 — it was written by *three* different events (creation,
  -- injection, read), so it could not tell "just remembered" from "just used", and the position derived
  -- from it pointed the wrong way: a fresh write landed at 0 (the habitat) instead of at the entrance.
  -- Kept so an old client can still read the row, and so the v9 migration has something to convert.
  mu_touched       REAL,
  -- v9: the signed axis. Position is lazily evaluated — nothing has to be written per μ:
  --
  --     p_now = p_base - (muNow - mu_base)
  --
  -- p_base is the last known position and mu_base the clock when it was known. Time moves the entry
  -- left without a write; only recall writes, and it writes both together. See docs/AXIS.md.
  p_base           REAL,
  mu_base          REAL
);
CREATE INDEX IF NOT EXISTS ix_memory_usage_inject ON memory_usage (inject_count DESC);
CREATE INDEX IF NOT EXISTS ix_memory_usage_read ON memory_usage (read_count DESC);
-- The axis is ordered ascending: the largest positions are the entrance, the smallest the forgotten end.
CREATE INDEX IF NOT EXISTS ix_memory_usage_position ON memory_usage (p_base DESC);
`;

/** DDL for a fresh database. Order matters: FTS and the head table follow `memory`. */
export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

-- v7: the trail behind the memory-unit counter. The counter lives in meta; this table only exists so
-- "why did the clock move" has an answer. The at column is wall clock, for a human reading the log,
-- and is never a criterion: no code path in this product decides anything from it.
CREATE TABLE IF NOT EXISTS mu_event (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  mu     REAL NOT NULL,
  add_n  INTEGER NOT NULL,
  use_n  INTEGER NOT NULL,
  reason TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memory (
  ord            INTEGER PRIMARY KEY AUTOINCREMENT,
  id             TEXT NOT NULL,
  revision       INTEGER NOT NULL,
  -- v20 dropped memory.kind. Five values described a shape; measurement showed the shape predicted nothing, and
  -- class asks the question that does. Two taxonomies described the same rows, and the survivor is the one the model
  -- reasons with. node.kind and entity.kind are different columns on different tables.
  scope          TEXT NOT NULL CHECK (scope IN ('session','workspace','project','global')),
  scope_key      TEXT NOT NULL,
  scope_label    TEXT NOT NULL DEFAULT '',
  title          TEXT NOT NULL,
  title_norm     TEXT NOT NULL DEFAULT '',
  body           TEXT NOT NULL,
  tags           TEXT NOT NULL DEFAULT '[]',
  entities       TEXT NOT NULL DEFAULT '[]',
  -- v19: status is a lifecycle, not a trust grade. The old values graded how much to believe a row; that question is
  -- gone, because every row the store writes carries an observation. What is left is what happened to it: it exists,
  -- it was replaced, or it was removed.
  status         TEXT NOT NULL CHECK (status IN ('active','superseded','deleted')),
  trust_source   TEXT NOT NULL DEFAULT 'tool',
  flags          TEXT NOT NULL DEFAULT '[]',
  valid_from     INTEGER NOT NULL,
  valid_to       INTEGER,
  recorded_at    INTEGER NOT NULL,
  supersedes     TEXT,
  superseded_by  TEXT,
  evidence       TEXT NOT NULL DEFAULT '{}',
  source_session TEXT,
  source_event   INTEGER,
  -- v19 removed the trust grades (verified / candidate / disputed); these two columns are what is left of that model.
  -- The write path stamps them at creation for every active row, so today they record "this revision was written", not a human
  -- verdict. Do not read them as trust; see CHANGELOG 8.0 "The trust grades are gone".
  verified_at    INTEGER,
  verified_by    TEXT,
  pinned         INTEGER NOT NULL DEFAULT 0,
  content_hash   TEXT NOT NULL,
  -- v3: a lesson's shape, renamed in v15 to say what they actually hold.
  --
  -- The original names described a *lesson*: pattern (the reusable shape of the problem), fix (the remedy), prevents
  -- (what breaks without it). What the code stored was an episode: the attempt, the next step, and what actually
  -- happened. prevents holding an outcome is the clearest case -- the name promised a counterfactual and delivered a
  -- report. Two of the three were therefore mislabelled in every row ever written, so v15 renames rather than adds.
  attempt        TEXT,
  next_step      TEXT,
  outcome        TEXT,
  when_condition TEXT,
  created_at     INTEGER NOT NULL,
  updated_at     INTEGER NOT NULL,
  deleted_at     INTEGER,
  -- v7: the memory unit this entry was born at. The store's only clock.
  mu_born        REAL,
  -- v8 added applies here; v17 removed it. It marked a memory as standing (every task) or topical (only when its
  -- subject comes up) — a distinction that paid for itself only while something injected memory every turn, because
  -- the injector had to choose standing rules in advance, without a model. With recall as a tool the model calls, the
  -- result list already says what matched, and the text says whether a constraint is standing. Its one remaining
  -- reader was the facet argument, which existed only to filter on it.
  -- v12: what this entry changes. kind described a shape and measurement showed the shape predicted nothing —
  -- the same "rule" was sometimes a UI requirement and sometimes a hard-won lesson. Class asks a question with
  -- exactly three answers: what I know (episode), what I may not do (boundary), what I can do (procedure).
  class          TEXT NOT NULL DEFAULT 'episode' CHECK (class IN ('episode', 'boundary', 'procedure')),
  -- v12: the μ at which this entry was last *looked at*, as distinct from mu_born when it was written.
  --
  -- Two readings are what make drift measurable: mu_now - mu_processed. One reading only says how old a
  -- memory is, which is not the question — an old rule that still applies is not stale, and a young one may
  -- already have been overtaken. keep sets this to the current μ, because looking is a form of processing.
  mu_processed   REAL,
  -- v12: procedure fields. A procedure is only a procedure if it has all of them: a goal, the conditions it
  -- holds under, ordered steps, an observable outcome, and a way to re-verify.
  --
  -- goal + when_condition + outcome_key are the tree: entries under one goal are branches of that goal,
  -- differentiated by the conditions they hold under, and two procedures sharing an outcome_key under the same
  -- goal reach the same place, and are therefore interchangeable when one of them breaks.
  goal           TEXT,
  outcome_key    TEXT,
  steps          TEXT,
  verify_cmd     TEXT,
  -- v12: boundary fields. A constraint written hard fails in both directions: too strong and it blocks
  -- legitimate work, too weak and it misses the accident it was written for. strength is the dial the model
  -- turns when it decides an entry is over- or under-reaching.
  strength       TEXT NOT NULL DEFAULT 'hard' CHECK (strength IN ('hard', 'soft', 'advisory')),
  exceptions     TEXT NOT NULL DEFAULT '[]',
  -- v12: provenance beyond a single parent — synthesized from several boundaries, split out of one, or derived
  -- from an earlier revision. Together with derives_from this answers "where did this come from, and why did
  -- it change" without keeping a change log nobody reads.
  lineage        TEXT NOT NULL DEFAULT '{}',
  -- v12: old titles and keywords a revision inherited. Without them, rewriting an entry silently makes it harder
  -- to find: people search by the words they remember, which are the words of the version they read.
  aliases        TEXT NOT NULL DEFAULT '[]',
  -- v12: why this revision exists. Required for anything other than the first revision.
  revision_reason TEXT,
  -- v13: sessions are the directory a memory lives in. Every memory is born in a conversation, so the session is a
  -- partition key rather than optional metadata.
  --
  -- source_session_title is a **snapshot**, not a lookup. A title is what the conversation was understood to be
  -- about at the time; regenerating it later does not retroactively change why this memory came to exist.
  source_session_title TEXT,
  -- v13: the set of sessions that have used this entry. A set rather than a counter because near-duplicates are
  -- returned together for one question, so summing double-counts while a set counts an occasion once. How many
  -- distinct workspaces appear here is the evidence a global scope claim should rest on, instead of a guess.
  hit_sessions   TEXT NOT NULL DEFAULT '[]',
  -- v14: where this memory comes from, as a place in the provenance tree rather than a flat scope label.
  --
  -- node_id points at the session node it was born in; path is the whole chain materialised as
  -- user:u/device:d/agent:a/workspace:w/session:s. The path is redundant on purpose: a subtree query becomes a
  -- string prefix match instead of a recursive walk, and — more importantly — the path travels with every search
  -- result, so a reader can tell where a memory came from without descending into it.
  node_id        TEXT,
  path           TEXT,
  -- v15: a lifecycle state that is not trust and not deletion.
  --
  -- archived_at is "I know this exists and I am deliberately not using it": reversible intent, still browsable, out of
  -- the default recall. It is distinct from deleted_at, which is "this is gone". Two states, because a store that
  -- cannot tell "not using" from "removed" can only choose between keeping everything and losing everything.
  --
  -- There was briefly a third state, disabled, copied from another plugin's schema. It had no reader and no distinct
  -- meaning: every case it was meant to cover is either archived (reversible) or deleted (gone). Adding a field because
  -- a neighbour has one is how a schema fills with words nobody uses.
  archived_at    INTEGER,
  -- v15: a stable slug, so an entry can be addressed by name across tools and across plugins that key on one.
  name           TEXT,
  UNIQUE (id, revision)
);

-- v14: the provenance tree. Every memory is born in a session, that session belongs to a workspace, run by an agent,
-- on a device, used by a person. That chain is not metadata — it is the semantics a reader uses to decide whether a
-- memory applies here.
CREATE TABLE IF NOT EXISTS node (
  id         TEXT PRIMARY KEY,
  kind       TEXT NOT NULL CHECK (kind IN ('user', 'device', 'agent', 'workspace', 'session', 'client', 'cli')),
  parent_id  TEXT,
  label      TEXT NOT NULL DEFAULT '',
  aliases    TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL,
  last_seen  INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS ix_node_parent ON node (parent_id);
CREATE INDEX IF NOT EXISTS ix_node_kind   ON node (kind);
CREATE INDEX IF NOT EXISTS ix_memory_node ON memory (node_id);
CREATE INDEX IF NOT EXISTS ix_memory_path ON memory (path);

CREATE INDEX IF NOT EXISTS ix_memory_class   ON memory (scope_key, class, status);
CREATE INDEX IF NOT EXISTS ix_memory_source_session ON memory (source_session);
CREATE INDEX IF NOT EXISTS ix_memory_goal    ON memory (scope_key, goal) WHERE goal IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_memory_outcome ON memory (scope_key, outcome_key) WHERE outcome_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS ix_memory_head  ON memory (id, revision DESC);
CREATE INDEX IF NOT EXISTS ix_memory_scope ON memory (scope_key, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS ix_memory_hash  ON memory (scope_key, content_hash);
CREATE INDEX IF NOT EXISTS ix_memory_title ON memory (scope_key, title_norm);
CREATE INDEX IF NOT EXISTS ix_memory_valid ON memory (valid_from, valid_to);
CREATE INDEX IF NOT EXISTS ix_memory_order  ON memory (scope_key, status, pinned, created_at);
CREATE INDEX IF NOT EXISTS ix_memory_recent ON memory (scope_key, status, created_at DESC);
CREATE INDEX IF NOT EXISTS ix_memory_source ON memory (source_session);

CREATE TABLE IF NOT EXISTS memory_head (
  id       TEXT PRIMARY KEY,
  ord      INTEGER NOT NULL,
  revision INTEGER NOT NULL,
  status   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS entity (
  id         TEXT PRIMARY KEY,
  scope_key  TEXT NOT NULL,
  norm_name  TEXT NOT NULL,
  name       TEXT NOT NULL,
  kind       TEXT NOT NULL DEFAULT 'thing',
  aliases    TEXT NOT NULL DEFAULT '[]',
  link_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE (scope_key, norm_name)
);
CREATE INDEX IF NOT EXISTS ix_entity_links ON entity (scope_key, link_count);

CREATE TABLE IF NOT EXISTS memory_entity (
  ord       INTEGER NOT NULL,
  entity_id TEXT NOT NULL,
  role      TEXT NOT NULL DEFAULT 'mention',
  PRIMARY KEY (ord, entity_id)
);
CREATE INDEX IF NOT EXISTS ix_memory_entity_entity ON memory_entity (entity_id);

-- v17: the relation graph is gone. It recorded supersession twice (once here, once in the supersedes column) and
-- offered conflicts / extends that no tool ever wrote. The relations this store does keep -- where a memory came from,
-- and what it replaced -- live on the entry as lineage and supersedes.

CREATE TABLE IF NOT EXISTS embedding (
  ord        INTEGER PRIMARY KEY,
  model      TEXT NOT NULL,
  dim        INTEGER NOT NULL,
  vec        BLOB NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS token_stat (
  token TEXT PRIMARY KEY,
  df    INTEGER NOT NULL DEFAULT 0
);

${MEMORY_USAGE_DDL}


-- request_stat.source (v4) records which surface produced an injection: 'section' is the
-- per-request system-prompt index, 'assist' is the optional once-per-session recall block.
-- Without it the two were indistinguishable, so recallAssist injections left no trace
-- anywhere and "why did this entry appear" could not be answered for them.
-- Kept outside the CREATE TABLE body on purpose: SQLite's ALTER TABLE ... DROP COLUMN
-- re-parses the stored statement and fails with "incomplete input" when it holds comments.
CREATE TABLE IF NOT EXISTS request_stat (
  id             INTEGER PRIMARY KEY AUTOINCREMENT,
  ts             INTEGER NOT NULL,
  session_id     TEXT,
  scope_key      TEXT,
  section_bytes  INTEGER NOT NULL,
  entries_listed INTEGER NOT NULL,
  entries_hidden INTEGER NOT NULL,
  source         TEXT,
  cwd            TEXT
);
CREATE INDEX IF NOT EXISTS ix_request_stat_ts ON request_stat (ts DESC);
CREATE INDEX IF NOT EXISTS ix_request_stat_source ON request_stat (source);

-- session_scope (v5) remembers the memory boundary a person chose for one conversation.
-- The default cannot be inferred well: one workspace directory may hold several independent
-- repositories, and every session opened there reports the same cwd, so "the directory" is
-- neither the project nor the conversation. When a person picks a boundary, it has to survive
-- the next turn, which means it lives in the database rather than in the panel's state.
CREATE TABLE IF NOT EXISTS session_scope (
  session_id TEXT PRIMARY KEY,
  mode       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

-- injection_exempt (v6) lists the conversations that must never receive a memory section.
--
-- The memory manager is the reason it exists: a session that curates, merges and deletes
-- memories must not have those same memories injected into its own prompt, or it judges the
-- content with a prompt the content already shaped. Its access to memory is the tools
-- (loci_search, loci_get), which is reading — not being written into.
--
-- Before this table the property held only as a side effect of delegationDepth > 0, which is
-- a fact about delegation, not about being a manager. An exemption that is a coincidence is not
-- a guarantee, and the failure would be silent.
CREATE TABLE IF NOT EXISTS injection_exempt (
  session_id TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5 (
  tokens,
  tokenize = 'unicode61 remove_diacritics 2'
);

-- v23 absence intervals (table DDL lives in MEMORY_ABSENCE_DDL so the 22→23 migration and a fresh database agree).
${MEMORY_ABSENCE_DDL}
`;

/** Keys written into `meta` on first creation. */
export const META_KEYS = Object.freeze({
  schemaVersion: 'schema_version',
  pluginVersion: 'plugin_version',
  createdAt: 'created_at',
  indexRev: 'index_rev',
  lastMaintenance: 'last_maintenance',
  /**
   * The Memory Unit counter — the only clock this store has.
   *
   * There is no independent notion of time in dsh-loci: MU *is* time. A wall-clock timestamp may appear
   * in a row, but never as a criterion — only as a note for a person reading the log.
   */
  muNow: 'mu_now',
  /** The Harness version this store has been used with, recorded at activation. */
  hostVersion: 'host_version',
  /**
   * The conversation whose prompt was assembled last: `{ sessionId, scopeKey, scopeKeys, cwd }`.
   *
   * Surfaces with no session handle (the sidebar card, the Memory panel, the boundary selector) use this to
   * describe "this conversation". It must not be derived only from `request_stat`: that table only receives a
   * row when a memory section is actually injected, so turning injection `off` froze the card's scope at the
   * last day injection ran. Kept in `meta` so it costs no schema version.
   */
  activeConversation: 'active_conversation',
});

/**
 * Create every table on a fresh database.
 * @param db - open handle with no schema yet.
 * @param options - `pluginVersion`, `now`.
 */
export function applySchema(db, options = {}) {
  const now = options.now ?? Date.now();
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(SCHEMA_SQL);
    const set = db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    set.run(META_KEYS.schemaVersion, String(SCHEMA_VERSION));
    set.run(META_KEYS.pluginVersion, String(options.pluginVersion ?? '0.0.0'));
    set.run(META_KEYS.createdAt, String(now));
    set.run(META_KEYS.indexRev, '1');
    db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
    db.exec('COMMIT');
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      /* keep the original failure */
    }
    throw error;
  }
}

/**
 * Read one meta value.
 * @param db - open handle.
 * @param key - meta key.
 * @returns the value, or `undefined`.
 */
export function readMeta(db, key) {
  const row = db.prepare('SELECT value FROM meta WHERE key = ?').get(key);
  return row?.value;
}

/**
 * Write one meta value.
 * @param db - open handle.
 * @param key - meta key.
 * @param value - value to store.
 */
export function writeMeta(db, key, value) {
  db.prepare('INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(
    key,
    String(value),
  );
}

/**
 * The schema version the database itself reports, falling back to
 * `PRAGMA user_version` for a database written before `meta` existed.
 * @param db - open handle.
 * @returns 0 for a brand-new file.
 */
export function databaseVersion(db) {
  const hasMeta = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'meta'")
    .get();
  if (hasMeta) {
    const value = readMeta(db, META_KEYS.schemaVersion);
    if (value !== undefined) return Number(value);
  }
  const row = db.prepare('PRAGMA user_version').get();
  return Number(row?.user_version ?? 0);
}

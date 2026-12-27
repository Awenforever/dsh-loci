/**
 * Schema migration and rollback.
 *
 * A migration is a small list of steps; each step runs in one immediate
 * transaction after a `VACUUM INTO` snapshot of the database, so a failed
 * upgrade leaves both the old database and a usable backup behind. Rollback is
 * deliberately "restore the snapshot", not a down-migration: a down-migration
 * that has to guess what data to drop is a data-loss tool, and the snapshot is
 * exact.
 * @module dsh-loci/store/migrate
 */
import { copyFileSync, existsSync, readdirSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { backupTo, closeDatabase, openDatabase, tableCounts, withTransaction } from './db.js';
import { MEMORY_ABSENCE_DDL, MEMORY_LESSON_DDL, MEMORY_USAGE_DDL, NODE_DDL } from './schema.js';
import {
  META_KEYS,
  SCHEMA_VERSION,
  applySchema,
  databaseVersion,
  readMeta,
  writeMeta,
} from './schema.js';
import { AXIS_DEFAULTS, anchorFromLegacy } from './axis.js';
import { MU_RESCALE } from './mu.js';

/**
 * Migrations shipped by this build. Empty at 1.0.0: the first real step lands
 * with the first backward-compatible schema change. The runner below is the
 * same code a future release uses, and `test/integration/migrate.test.mjs`
 * drives it with a rehearsal step so the path is never untested.
 * @type {Array<{from:number,to:number,up:(db:import('node:sqlite').DatabaseSync)=>void,verify?:(db:import('node:sqlite').DatabaseSync)=>void}>}
 */
export const SHIPPED_MIGRATIONS = [
  {
    from: 1,
    to: 2,
    // v2 adds per-entry usage counters. The table is new and empty, so the
    // migration cannot lose a row; the row-count guard in \`migrate()\` still runs
    // over every existing table and would catch a mistake here.
    up(db) {
      db.exec(MEMORY_USAGE_DDL);
    },
  },
  {
    from: 2,
    to: 3,
    // Four nullable columns: no row can be lost, and every existing entry simply has
    // no lesson shape yet.
    up(db) {
      db.exec(MEMORY_LESSON_DDL);
    },
  },
  {
    from: 3,
    to: 4,
    // One nullable column recording which surface injected a row. Existing rows get
    // NULL and are read as `section`, which is what they were: nothing but the index
    // wrote to this table before the assist started recording itself.
    up(db) {
      db.exec('ALTER TABLE request_stat ADD COLUMN source TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS ix_request_stat_source ON request_stat (source)');
      db.exec("UPDATE request_stat SET source = 'section' WHERE source IS NULL");
    },
  },
  {
    from: 4,
    to: 5,
    // A table and a nullable column, no backfill.
    //
    // `session_scope` remembers the memory boundary a person chose for one conversation.
    // `request_stat.cwd` lets a surface outside the session (the panel) answer "where does
    // this conversation's memory go?" — a scope key is a hash, so it cannot be turned back
    // into a directory, and the panel has no session handle. Existing rows keep NULL and
    // simply have no recorded directory, which the resolver treats as "cannot infer".
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS session_scope (
  session_id TEXT PRIMARY KEY,
  mode       TEXT NOT NULL,
  updated_at INTEGER NOT NULL
)`);
      db.exec('ALTER TABLE request_stat ADD COLUMN cwd TEXT');
    },
  },
  {
    from: 5,
    to: 6,
    // One table, no backfill and no column changes: a session with no exemption row keeps its
    // current behaviour, so the upgrade changes nobody's answer.
    //
    // `injection_exempt` makes "the memory manager is never given its own memory" a stored fact
    // rather than a side effect of delegation depth. Existing managers, if any were created
    // before this version, simply were not recorded — the table starts empty on purpose rather
    // than guessing which sessions were which.
    up(db) {
      db.exec(`CREATE TABLE IF NOT EXISTS injection_exempt (
  session_id TEXT PRIMARY KEY,
  reason     TEXT NOT NULL,
  created_at INTEGER NOT NULL
)`);
    },
  },
  {
    from: 6,
    to: 7,
    // The memory unit becomes the store's only clock.
    //
    // Two nullable columns and one table. Nullable because there are two populations: rows written
    // after this version carry a real MU stamp, and rows written before it have no MU history at all —
    // those are backfilled to the current counter value, which says "their clock starts now" rather
    // than inventing a past for them. A fabricated age would be worse than an honest zero: it would
    // make curated entries from months ago look freshly used.
    //
    // The `at` column in mu_event is wall clock, kept only so a person reading the log can line it up
    // with their own day. Nothing reads it as a criterion.
    up(db) {
      addColumnIfMissing(db, 'memory_usage', 'mu_touched', 'REAL');
      addColumnIfMissing(db, 'memory', 'mu_born', 'REAL');
      db.exec(`CREATE TABLE IF NOT EXISTS mu_event (
  id     INTEGER PRIMARY KEY AUTOINCREMENT,
  at     INTEGER NOT NULL,
  mu     REAL NOT NULL,
  add_n  INTEGER NOT NULL,
  use_n  INTEGER NOT NULL,
  reason TEXT NOT NULL
)`);
      const current = Number(readMeta(db, META_KEYS.muNow) ?? 0);
      db.prepare('UPDATE memory_usage SET mu_touched = ? WHERE mu_touched IS NULL').run(current);
      db.prepare('UPDATE memory SET mu_born = ? WHERE mu_born IS NULL').run(current);
      writeMeta(db, META_KEYS.muNow, String(current));
    },
  },
  {
    from: 7,
    to: 8,
    why:
      'A rule about icon placement was injected 397 times into a session about something else. The core ' +
      'took every kind=rule because there was no way to say "this one only applies when the subject ' +
      'comes up" — importance had a column and a sort key but no caller ever passed it, so all 29 rules ' +
      'sat at the default 3 and ordering fell through to a clock that every injection reset. This adds ' +
      'the missing field.',
    // The default is `topic`, applied to every existing row.
    //
    // That is deliberately the conservative reading: we never asked whether a stored rule is standing,
    // so the honest answer is "not proven", and unproven means it goes through retrieval like everything
    // else. Backfilling `always` would preserve the exact behaviour this migration exists to end.
    //
    // A person can reclassify afterwards; `scripts/diag/applies-classify.mjs` produces the list and the
    // evidence for each verdict, and every change is a normal revision the audit keeps.
    up(db) {
      addColumnIfMissing(db, 'memory', 'applies', "TEXT NOT NULL DEFAULT 'topic'");
      db.exec("CREATE INDEX IF NOT EXISTS ix_memory_applies ON memory (scope_key, applies, status)");
      // Rows added by the ALTER carry the default; make it explicit so a later default change cannot
      // silently reinterpret existing data.
      db.prepare("UPDATE memory SET applies = 'topic' WHERE applies IS NULL OR applies = ''").run();
    },
  },
  {
    from: 8,
    to: 9,
    why:
      'The position was p = max(0, muNow - mu_touched): non-negative, so it had no entrance and no ' +
      'compression region, and it moved the wrong way — the newest entry sat at 0 (the habitat) while older ' +
      'entries drifted right. The document it was meant to implement describes a signed axis where new ' +
      'memories land at +R and time pushes everything left. Worse, mu_touched was written by three different ' +
      'events (creation, injection, read), so p could not distinguish "just remembered" from "just used": ' +
      'among entries never once injected, p ranged from 1.61 to 366.56. This replaces the column with an ' +
      'anchor pair so position is evaluated instead of stored.',
    up(db) {
      addColumnIfMissing(db, 'memory_usage', 'p_base', 'REAL');
      addColumnIfMissing(db, 'memory_usage', 'mu_base', 'REAL');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_usage_position ON memory_usage (p_base DESC)');

      const current = Number(readMeta(db, META_KEYS.muNow) ?? 0);
      // Every live entry needs a row: an entry written before usage tracking existed may have none, and
      // leaving it without an anchor would silently drop it from every position-based view.
      db.prepare(
        `INSERT INTO memory_usage (id, inject_count, read_count)
         SELECT m.id, 0, 0 FROM memory m WHERE m.valid_to IS NULL
           AND NOT EXISTS (SELECT 1 FROM memory_usage u WHERE u.id = m.id)`,
      ).run();

      const pending = db.prepare('SELECT id, mu_touched, inject_count FROM memory_usage WHERE p_base IS NULL').all();
      const update = db.prepare('UPDATE memory_usage SET p_base = ?, mu_base = ? WHERE id = ?');
      for (const row of pending) {
        // `inject_count` decides where the entry started. Never injected: it fell in at the entrance and has
        // been drifting. Injected at least once: its last touch was the moment it sat at the habitat, so its
        // current position is the drift since then. Using the entrance rule for both put an entry injected
        // 442 times into the "brand new, never digested" region.
        const anchor = anchorFromLegacy(row.mu_touched, current, AXIS_DEFAULTS.entranceDepth, {
          injected: Number(row.inject_count ?? 0) > 0,
        });
        update.run(anchor.pBase, anchor.muBase, row.id);
      }

      const nearZero = db
        .prepare('SELECT COUNT(*) AS n FROM memory_usage WHERE p_base IS NOT NULL AND ABS(p_base) < ?')
        .get(AXIS_DEFAULTS.entranceDepth * 0.05).n;
      writeMeta(db, 'axis_migrated_from_legacy', String(pending.length));
      writeMeta(db, 'axis_migrated_near_habitat', String(nearZero));
    },
  },
  {
    from: 9,
    to: 10,
    /**
     * Re-express every stored μ in the new unit.
     *
     * v10 changed what drives the clock (`docs/MU-DRIVER.md`): accretion weighted by novelty, supersedes in
     * full, injections nearly nothing. The old driver let 1007 injections move the counter 99.9% of the way,
     * which made one μ about one minute of wall clock.
     *
     * `MU_RESCALE` is not a cosmetic divisor. It is the ratio the **new** formula would have produced over the
     * same history: 1425 μ under the old driver, ≈29 μ when its 48 writes, 1007 injections and turn count are
     * replayed through the new equations. Dividing stored values by it keeps every anchor's distance to the
     * clock meaning what it meant before, in the unit the clock now uses.
     *
     * **What this changes**: nothing about where an entry sits *relative to the axis it was measured against*
     * — every μ quantity including `p_base` is divided by the same number. What does change is the axis
     * parameters (`R`, `δ`), which were re-tuned separately and lengthen memory life deliberately.
     */
    up(db) {
      // `meta` is key-value, not a row of columns — the counter lives in `key = 'mu_now'`.
      db.prepare("UPDATE meta SET value = CAST(value AS REAL) / ? WHERE key = 'mu_now'").run(MU_RESCALE);
      const columns = [
        ['memory', 'mu_born'],
        ['memory_usage', 'mu_touched'],
        ['memory_usage', 'mu_base'],
        ['memory_usage', 'p_base'],
      ];
      const present = (table, column) =>
        db.prepare(`PRAGMA table_info(${table})`).all().some((row) => row.name === column);
      for (const [table, column] of columns) {
        // A column may not exist yet on a database rewound far enough; skipping is correct because a value
        // that was never written cannot be in the old unit.
        if (!present(table, column)) continue;
        db.prepare(`UPDATE ${table} SET ${column} = ${column} / ? WHERE ${column} IS NOT NULL`).run(MU_RESCALE);
      }
      // The trail is diagnostic, not state — but leaving it in old units would make every "why did the clock
      // move" answer a lie by exactly the rescale factor.
      db.prepare('UPDATE mu_event SET mu = mu / ?').run(MU_RESCALE);
      writeMeta(db, 'mu_rescaled_from_legacy', String(MU_RESCALE));
    },
  },
  {
    from: 10,
    to: 11,
    /**
     * Give every entry a compaction level.
     *
     * The axis has always claimed that a travelling memory is digested and then compressed. Until v11 the entry
     * itself never changed: it decayed in position while keeping every byte. This column is where that
     * degradation is recorded.
     *
     * Existing rows start at **0**, not at their computed level. Compacting them here would rewrite the content
     * of memories nobody asked to have rewritten, on the strength of positions that were themselves inferred
     * from the old model (`docs/AXIS.md` §6). The first compaction pass after the upgrade does that work
     * visibly, on positions the new dynamics produced.
     */
    up(db) {
      if (!db.prepare('PRAGMA table_info(memory)').all().some((row) => row.name === 'compact_level')) {
        db.exec('ALTER TABLE memory ADD COLUMN compact_level INTEGER NOT NULL DEFAULT 0');
      }
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_compact ON memory (compact_level) WHERE compact_level > 0');
    },
  },
  {
    from: 11,
    to: 12,
    /**
     * Give memory a class, a clock reading per entry, and the fields the three classes need.
     *
     * Three changes, each of which fixes something the previous shape could not express:
     *
     * 1. **`class`** (episode / boundary / procedure). The old `kind` described a *shape*, and measurement showed
     *    the shape predicted nothing: the same "rule" was sometimes a UI requirement and sometimes a hard-won
     *    lesson. Class describes *what the entry changes* — what I know, what I may not do, what I can do.
     *    Backfilled from `kind` because the old values are the only evidence of intent available.
     *
     * 2. **`mu_processed`**. `mu_born` said when an entry was written; nothing said when it was last looked at.
     *    Without both readings a memory cannot report how far it has drifted, and drift is the only clock reading
     *    the model needs in order to decide whether an entry is still current.
     *
     * 3. **Class-specific fields.** A procedure needs a goal, its preconditions, ordered steps, an observable
     *    outcome and a way to re-verify. A boundary needs a strength dial, exceptions and lineage. These are
     *    nullable because an entry only fills the ones its class uses.
     *
     * `compact_level` is dropped: compaction no longer exists, and leaving a column that records how much of a
     * body a script deleted would invite its return.
     */
    up(db) {
      const columns = db.prepare('PRAGMA table_info(memory)').all();

      addColumnIfMissing(db, 'memory', 'class', "TEXT NOT NULL DEFAULT 'episode'");
      addColumnIfMissing(db, 'memory', 'mu_processed', 'REAL');
      addColumnIfMissing(db, 'memory', 'goal', 'TEXT');
      addColumnIfMissing(db, 'memory', 'outcome_key', 'TEXT');
      addColumnIfMissing(db, 'memory', 'steps', 'TEXT');
      addColumnIfMissing(db, 'memory', 'verify_cmd', 'TEXT');
      addColumnIfMissing(db, 'memory', 'strength', "TEXT NOT NULL DEFAULT 'hard'");
      addColumnIfMissing(db, 'memory', 'exceptions', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing(db, 'memory', 'lineage', "TEXT NOT NULL DEFAULT '{}'");
      addColumnIfMissing(db, 'memory', 'aliases', "TEXT NOT NULL DEFAULT '[]'");
      addColumnIfMissing(db, 'memory', 'revision_reason', 'TEXT');

      // Backfill from the only evidence of intent the old rows carry.
      //
      // `semantic` maps to `episode` rather than `boundary`: a semantic claim was an observation, and the
      // boundary class is for something that forbids or requires — a stronger claim than the old field made.
      if (hasColumn(db, 'memory', 'kind')) {
        db.exec(`
          UPDATE memory SET class = CASE kind
            WHEN 'procedural' THEN 'procedure'
            WHEN 'rule'       THEN 'boundary'
            ELSE                   'episode'
          END
          WHERE class = 'episode'
        `);
      }

      // An entry written before this version was never processed, so its birth reading is the honest start.
      db.exec('UPDATE memory SET mu_processed = mu_born WHERE mu_processed IS NULL');

      // `compact_level` was only ever set by the deleted compaction pass.
      if (columns.some((row) => row.name === 'compact_level')) {
        try {
          db.exec('DROP INDEX IF EXISTS ix_memory_compact');
          db.exec('ALTER TABLE memory DROP COLUMN compact_level');
        } catch {
          // SQLite older than 3.35 cannot drop a column. Leaving it is harmless: nothing reads it any more.
        }
      }

      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_class ON memory (scope_key, class, status)');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_goal ON memory (scope_key, goal) WHERE goal IS NOT NULL');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_outcome ON memory (scope_key, outcome_key) WHERE outcome_key IS NOT NULL');
    },
  },
  {
    from: 12,
    to: 13,
    /**
     * Sessions become the directory a memory lives in.
     *
     * Every memory is born in a conversation — nothing appears out of nowhere — so the session is a partition key
     * rather than optional metadata. Two fields complete that picture:
     *
     * - **`source_session_title`** is a snapshot of the title the birth session had. Stored, not looked up, because a
     *   title is what the conversation was understood to be about at the time: if it is later regenerated, that does
     *   not retroactively change why this memory came to exist. Provenance is history, and history does not get
     *   rewritten by a better summary.
     * - **`hit_sessions`** is the set of sessions that have used the entry. A set, not a counter: the existing
     *   `inject_count` double-counts, because near-duplicates are returned together for the same question, while a
     *   set naturally counts an occasion once. From this set a second fact becomes derivable — how many distinct
     *   workspaces have needed this entry — and that is what a `global` scope claim should rest on instead of a
     *   person's guess.
     *
     * Both are nullable/defaulted: rows written before this version keep an empty set and no title, which is honest
     * rather than a fabricated history.
     */
    up(db) {
      addColumnIfMissing(db, 'memory', 'source_session_title', 'TEXT');
      addColumnIfMissing(db, 'memory', 'hit_sessions', "TEXT NOT NULL DEFAULT '[]'");

      // Existing rows: seed the set with the only session we can prove used the entry, so the field is not useless
      // on day one. Recalled-but-not-born usage cannot be reconstructed, and inventing it would defeat the purpose.
      //
      // The element must be an **object** — `{id, workspace, mu}` — because that is what every reader and writer of
      // this column uses. The first version wrote `json_array(source_session)`, a bare string, so the migration
      // produced a shape the reader's `typeof hit === 'object'` filter silently discarded: the seed was invisible
      // immediately, and the first recorded hit dropped it entirely. A migration that writes something the same code
      // cannot read is worse than one that writes nothing.
      db.exec(`
        UPDATE memory
           SET hit_sessions = json_array(
                 json_object('id', source_session, 'workspace', NULL, 'mu', NULL)
               )
         WHERE source_session IS NOT NULL
           AND (hit_sessions IS NULL OR hit_sessions = '[]')
           AND json_valid(coalesce(hit_sessions, '[]'))
      `);

      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_source_session ON memory (source_session)');
    },
  },
  {
    from: 13,
    to: 14,
    /**
     * Provenance becomes a tree instead of a flat scope label.
     *
     * Every memory is born in a session; that session belongs to a workspace, run by an agent, on a device, used by a
     * person. That chain is not metadata — it is the semantics a reader uses to decide whether a memory applies here.
     * A memory about the Hermes upgrade can be judged irrelevant to a GitHub question from its path alone, without
     * reading the body.
     *
     * Nothing is invented for existing rows.
     *
     * The only thing an old row can prove is the session it names in `source_session`. The workspace, agent and device
     * it ran on are not recorded anywhere, and the current machine is not necessarily the one that produced it. So the
     * chain is built as far as the evidence goes and the rest is marked `unknown` — a wrong ancestor is worse than a
     * missing one, because the whole point of the path is to be trusted without descending into it.
     */
    up(db) {
      // An upgraded database has never seen this table; a new one gets it from SCHEMA_SQL. A migration that assumed
      // otherwise failed with "no such table: node" the first time it ran against a real v13 file.
      db.exec(NODE_DDL);
      addColumnIfMissing(db, 'memory', 'node_id', 'TEXT');
      addColumnIfMissing(db, 'memory', 'path', 'TEXT');

      // Seed the tree with what the old rows can prove: one unknown-rooted chain per distinct session.
      const sessions = db
        .prepare(
          `SELECT DISTINCT source_session, source_session_title
             FROM memory
            WHERE source_session IS NOT NULL AND source_session != ''
              AND (path IS NULL OR path = '')`,
        )
        .all();

      const insertNode = db.prepare(
        `INSERT INTO node (id, kind, parent_id, label, aliases, created_at, last_seen)
         VALUES (?, ?, ?, ?, '[]', ?, ?)
         ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen,
                                       label = CASE WHEN node.label = '' THEN excluded.label ELSE node.label END`,
      );
      const updateRow = db.prepare('UPDATE memory SET node_id = ?, path = ? WHERE source_session = ?');
      const now = Date.now();

      for (const row of sessions) {
        const sessionNode = `session:${row.source_session}`;
        // A leading `unknown:` segment means the levels above this one were never recorded. The trailing slash is not
        // decoration: every path ends with one so that a subtree prefix match cannot confuse `session:s1` with
        // `session:s10`.
        const path = `unknown:/${sessionNode}/`;
        insertNode.run(sessionNode, 'session', null, row.source_session_title ?? '', now, now);
        updateRow.run(sessionNode, path, row.source_session);
      }

      // Rows with no session at all get no path rather than a fabricated one; they are still readable and searchable.
      db.exec('CREATE INDEX IF NOT EXISTS ix_node_parent ON node (parent_id)');
      db.exec('CREATE INDEX IF NOT EXISTS ix_node_kind ON node (kind)');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_node ON memory (node_id)');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_path ON memory (path)');
    },
  },
  {
    from: 14,
    to: 15,
    /**
     * The names finally match what the columns hold, and "not using this" becomes a state of its own.
     *
     * `pattern`, `fix` and `prevents` described a lesson's shape. What the code stored was an episode's attempt, next
     * step and outcome — `prevents` most obviously, since its name promises a counterfactual and its content is a
     * report of what happened. Every row ever written carried the wrong labels, so this renames rather than adds.
     *
     * `archived_at` separates a third thing from the two that `deleted_at` was carrying: "I am deliberately not using
     * this" is reversible intent, "this is gone" is removal, and a store that cannot tell them apart either keeps
     * everything or loses everything. A third state (`disabled`) was drafted and dropped: it had no reader and no
     * meaning distinct from these two.
     */
    up(db) {
      renameColumnIfPresent(db, 'memory', 'pattern', 'attempt');
      renameColumnIfPresent(db, 'memory', 'fix', 'next_step');
      renameColumnIfPresent(db, 'memory', 'prevents', 'outcome');
      addColumnIfMissing(db, 'memory', 'archived_at', 'INTEGER');
      addColumnIfMissing(db, 'memory', 'name', 'TEXT');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_name ON memory (name)');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_archived ON memory (archived_at)');
    },
  },
  {
    from: 15,
    to: 16,
    /**
     * The two v1 rank columns go.
     *
     * `tier` sorted the injected index by a hand-assigned priority. The index is opt-in now, and `pinned` already means
     * "a person asked for this not to drift", so the number sorted nothing a fact did not already say. `importance` had
     * a column, a sort key and no caller for eleven releases — the same shape of dead weight as `disabled`.
     *
     * The index that named `tier` is replaced rather than dropped: the query it served still exists, it just orders by
     * `pinned` now.
     */
    up(db) {
      db.exec('DROP INDEX IF EXISTS ix_memory_tier');
      // SQLite refuses to drop a column an index still names, so the replacement comes first.
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_order ON memory (scope_key, status, pinned, created_at)');
      dropColumnIfPresent(db, 'memory', 'tier');
      dropColumnIfPresent(db, 'memory', 'importance');
    },
  },
  {
    from: 16,
    to: 17,
    /**
     * Drop the relation graph.
     *
     * The table recorded supersession twice — once as a row here, once in the `supersedes` column — and offered
     * `conflicts` / `extends` that no tool ever wrote, because `loci_record` and `loci_revise` never pass a relations
     * argument. A table nothing can write, read by one renderer that therefore never had output, is a schema describing a
     * capability the product does not have.
     *
     * The relations that ARE recorded stay where they are: `lineage.derivesFrom` on the entry, and `supersedes` /
     * `superseded_by` as columns. Nothing is lost by dropping this table; the duplicate is.
     */
    up(db) {
      db.exec('DROP TABLE IF EXISTS memory_edge');
    },
  },
  {
    from: 17,
    to: 18,
    /**
     * Drop `applies`.
     *
     * The column recorded whether a memory was standing (every task) or topical (only when its subject comes up). That
     * distinction existed to drive an injector that had to choose, without a model, which rules to put in front of the
     * model every turn. Recall is a tool the model calls now, so the list of results already says what matched.
     *
     * Its only reader left was the `facet` argument of `loci_recall`, which is removed in the same change. Nothing is
     * lost: the text of a constraint says whether it is standing.
     */
    up(db) {
      // The index names the column, so it has to go first: SQLite refuses DROP COLUMN while an index still references it,
      // and reports the failure as "error in index ix_memory_applies after drop column".
      db.exec('DROP INDEX IF EXISTS ix_memory_applies');
      dropColumnIfPresent(db, 'memory', 'applies');
    },
  },
  {
    from: 18,
    to: 19,
    /**
     * Status becomes a lifecycle instead of a trust grade.
     *
     * The old values said how much to believe a row. That question is gone: every row the store writes carries an
     * observation, so "verified" was a constant; nothing parks a row as a candidate; and "disputed" describes the words
     * (they read like an order) rather than the memory, which the instruction-like flag already records.
     *
     * The information is moved, not dropped: a quarantined row gains instruction-like, and one that had been parked gains
     * ungrounded, so a reader can still see it was never backed by an observation.
     */
    up(db) {
      const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='memory'").get();
      if (hasTable !== undefined) {
        db.exec(
          "UPDATE memory SET flags = CASE" +
            " WHEN status = 'disputed' AND instr(flags, 'instruction-like') = 0 THEN json_insert(flags, '$[#]', 'instruction-like')" +
            " WHEN status = 'candidate' AND instr(flags, 'ungrounded') = 0 THEN json_insert(flags, '$[#]', 'ungrounded')" +
            ' ELSE flags END' +
            " WHERE status IN ('disputed', 'candidate')",
        );
      }
      rebuildMemoryTable(
        db,
        "status IN ('candidate','verified','disputed','superseded','deleted')",
        "status IN ('active','superseded','deleted')",
        {
          status:
            "CASE status WHEN 'candidate' THEN 'active' WHEN 'verified' THEN 'active' WHEN 'disputed' THEN 'active' ELSE status END",
        },
      );
    },
  },
  {
    from: 19,
    to: 20,
    /**
     * Drop memory.kind.
     *
     * Five values described the shape of a memory. The v12 migration already recorded the measurement that killed it: the
     * same rule was sometimes a UI requirement and sometimes a hard-won lesson, so the shape predicted nothing. class
     * replaced it with the question that does predict something, and every row's class was derived from its kind at v12 —
     * so this drops a duplicate rather than information.
     */
    up(db) {
      // Recover the class kind was carrying for rows that never got one, before the column that holds it disappears.
      //
      // The old `loci_write` took `kind` and not `class`, so write() stored the DDL default. For those rows the class column
      // says 'episode' because nobody set it, not because anyone chose it, and kind is the only honest record of what they
      // were. The condition is narrow on purpose: a row whose class is already something else was set deliberately and is
      // left alone.
      if (hasColumn(db, 'memory', 'kind') && hasColumn(db, 'memory', 'class')) {
        db.exec(
          "UPDATE memory SET class = CASE kind" +
            "   WHEN 'rule' THEN 'boundary'" +
            "   WHEN 'procedural' THEN 'procedure'" +
            '   ELSE class END' +
            " WHERE class = 'episode' AND kind IN ('rule', 'procedural')",
        );
      }

      // The index names the column, so it is dropped and recreated without it.
      db.exec('DROP INDEX IF EXISTS ix_memory_scope');
      dropColumnIfPresent(db, 'memory', 'kind');
      db.exec('CREATE INDEX IF NOT EXISTS ix_memory_scope ON memory (scope_key, status, updated_at DESC)');
    },
  },
  {
    from: 20,
    to: 21,
    /**
     * Record when an entry was last *used*, separately from when its axis anchor was written.
     *
     * Both creation and recall write mu_base, so the age of the anchor cannot distinguish "nobody has touched this since it was
     * written" from "written a minute ago" — and the card was reporting that age under a label that claimed to be about use.
     * The column starts NULL: "never used" is a fact, and back-filling it from mu_base would invent one.
     */
    up(db) {
      addColumnIfMissing(db, 'memory_usage', 'mu_active', 'REAL');
    },
  },
  {
    from: 21,
    to: 22,
    /**
     * Count recall hits. A hit means the summary was returned and consumed; it is neither an injection (the entry was only listed) nor
     * a read (the full text was opened). Existing rows start at 0: the column records future hits only, and back-filling it from
     * reads would invent activity that never happened.
     */
    up(db) {
      addColumnIfMissing(db, 'memory_usage', 'hit', 'INTEGER NOT NULL DEFAULT 0');
    },
  },
  {
    from: 22,
    to: 23,
    /**
     * Retain absence intervals. `forget({ mode: 'restore' })` and `archive(id, false)` clear `deleted_at` /
     * `archived_at`; from v23 on the closed interval `[start, end)` is written to `memory_absence` first, so an as-of
     * view keeps answering "nothing was current then" for the deleted/archived window even after the entry came back.
     * Existing databases have no recorded gaps — the table starts empty, which is the honest state: past restores were
     * never recorded anywhere.
     */
    up(db) {
      db.exec(MEMORY_ABSENCE_DDL);
    },
  },
];

/**
 * Add a column only when the table does not already have it.
 *
 * A migration should move a database from one *logical* version to the next, not assume the exact
 * physical shape it starts from: a test that rebuilds a table from the current DDL constant, or a
 * hand-repaired file, can already carry the column. Guarding makes the step re-runnable, where a bare
 * `ALTER` fails with a duplicate-column error on an upgrade path that is hard to reach and harder to
 * debug.
 *
 * @param db - open handle.
 * @param table - table name.
 * @param column - column name.
 * @param type - column type.
 */
/**
 * Rename a column when the old name is still there.
 *
 * Renaming rather than add-and-copy keeps the rows, the indexes and the JSON blobs intact, and it makes the intent
 * explicit in the schema history: the data was always what the new name says, only the label was wrong.
 *
 * @param db - open database.
 * @param table - table name.
 * @param from - current column name.
 * @param to - new column name.
 */
/**
 * Drop a column when it is still there.
 *
 * A migration that assumes a column exists fails on a database that has already been through a later one; one that
 * assumes it does not fails on a database that has not. Both are cheap to check.
 *
 * @param db - open database.
 * @param table - table name.
 * @param column - column name.
 */
function dropColumnIfPresent(db, table, column) {
  const present = db
    .prepare('PRAGMA table_info(' + table + ')')
    .all()
    .map((row) => row.name);
  if (!present.includes(column)) return;
  db.exec('ALTER TABLE ' + table + ' DROP COLUMN ' + column);
}
function renameColumnIfPresent(db, table, from, to) {
  const present = db
    .prepare('PRAGMA table_info(' + table + ')')
    .all()
    .map((row) => row.name);
  if (present.includes(to)) return;
  if (!present.includes(from)) return;
  db.exec('ALTER TABLE ' + table + ' RENAME COLUMN ' + from + ' TO ' + to);
}
/**
 * Whether a table currently has a column.
 *
 * Migrations run in order and each assumes the shape the previous one left. A database restored from a snapshot, or built
 * from a newer schema and stamped with an older version, breaks that assumption — and the failure is a bare
 * "no such column" from inside a step that would otherwise be a no-op.
 *
 * @param db - open database.
 * @param table - table name.
 * @param column - column name.
 * @returns true when the column exists.
 */
function hasColumn(db, table, column) {
  try {
    return db.prepare('PRAGMA table_info(' + table + ')').all().some((row) => row.name === column);
  } catch {
    return false;
  }
}

/**
 * Rebuild the memory table with a new CHECK constraint.
 *
 * SQLite cannot alter a constraint in place, so the table is recreated and every row copied BY NAME. Copying by name rather
 * than by position is the point: a positional copy is how a column shift becomes "the body is in tags" weeks later.
 *
 * @param db - open database, inside a transaction.
 * @param oldCheck - the constraint text as it appears in the existing DDL.
 * @param newCheck - its replacement.
 * @param transforms - per-column SQL expressions applied during the copy.
 */
function rebuildMemoryTable(db, oldCheck, newCheck, transforms = {}) {
  const ddl = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='memory'").get()?.sql;
  if (typeof ddl !== 'string') throw new Error('memory table not found');

  const indexes = db
    .prepare("SELECT name, sql FROM sqlite_master WHERE type='index' AND tbl_name='memory' AND sql IS NOT NULL")
    .all();
  for (const index of indexes) db.exec('DROP INDEX IF EXISTS ' + index.name);

  const rebuilt = ddl
    .replace(/^CREATE TABLE\s+("?memory"?)/i, 'CREATE TABLE memory_rebuilt')
    .replace(oldCheck, newCheck);
  if (!rebuilt.includes(newCheck)) throw new Error('the new constraint did not land; the old text may differ');
  db.exec(rebuilt);

  const columns = db.prepare('PRAGMA table_info(memory)').all().map((row) => row.name);
  const quoted = columns.map((name) => '"' + name + '"');
  const selected = columns.map((name) => {
    const expression = transforms[name];
    return expression === undefined ? '"' + name + '"' : expression + ' AS "' + name + '"';
  });
  db.exec('INSERT INTO memory_rebuilt (' + quoted.join(', ') + ') SELECT ' + selected.join(', ') + ' FROM memory');
  db.exec('DROP TABLE memory');
  db.exec('ALTER TABLE memory_rebuilt RENAME TO memory');

  for (const index of indexes) {
    try {
      db.exec(index.sql);
    } catch {
      // An index naming a dropped column cannot come back; the schema's own list omits it too.
    }
  }
}


function addColumnIfMissing(db, table, column, type) {
  const present = db
    .prepare('PRAGMA table_info(' + table + ')')
    .all()
    .map((row) => row.name);
  if (present.includes(column)) return;
  db.exec('ALTER TABLE ' + table + ' ADD COLUMN ' + column + ' ' + type);
}

/**
 * Whether the file already holds the Loci core table.
 * A version-0 file with a `memory` table is a pre-release database that must
 * be migrated; a version-0 file without one is a brand-new database.
 * @param db - open handle.
 * @returns true when legacy tables exist.
 */
function hasCoreTable(db) {
  const row = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory'")
    .get();
  return row !== undefined;
}

/**
 * Bring a database up to the requested schema version.
 * @param db - open handle.
 * @param options - `migrations`, `target`, `backupDir`, `pluginVersion`, `now`,
 *   `log`, `backup:false` to skip the snapshot (tests that own their own copy).
 * @returns `{from, to, steps, backup}`; `to` is the version actually present afterwards (a fresh database is
 *   created at the shipped schema, so `to` reports that real version, not a requested lower target). Throws when
 *   `target` is not a positive whole number — before touching the database or writing a snapshot (8.6.130).
 */
export function migrate(db, options = {}) {
  const now = options.now ?? Date.now();
  const log = options.log;
  const target = options.target ?? SCHEMA_VERSION;
  // 8.6.130: a target that is not a positive whole number used to slip through — NaN made every comparison false
  // (a fresh database reported `to: NaN`; an existing one took a stray `pre-vNaN-…` snapshot and reported success),
  // and fractions / negatives were echoed back as if they were schema versions. Validate before any write.
  if (typeof target !== 'number' || !Number.isSafeInteger(target) || target < 1) {
    throw new Error(`schema target must be a positive whole number (got ${String(target)})`);
  }
  const migrations = options.migrations ?? SHIPPED_MIGRATIONS;
  const from = databaseVersion(db);

  if (from === 0 && !hasCoreTable(db)) {
    applySchema(db, { pluginVersion: options.pluginVersion, now });
    return { from: 0, to: databaseVersion(db), steps: ['create'], backup: undefined };
  }

  if (from > target) {
    throw new Error(
      `database schema v${from} is newer than this build (v${target}); upgrade dsh-loci instead of downgrading`,
    );
  }
  if (from === target) return { from, to: target, steps: [], backup: undefined };

  let backup;
  if (options.backup !== false && options.backupDir) {
    // 8.6.157: same-millisecond collision safety for the automatic pre-migration backup — see Store.snapshot.
    // The embedded epoch-ms suffix is advanced by the smallest free step instead of letting backupTo replace a
    // file that already holds that name (another migration's backup, or a manual copy a user put there).
    let stamp = Number(now);
    backup = join(options.backupDir, `pre-v${target}-${stamp}.db`);
    while (existsSync(backup)) {
      stamp += 1;
      backup = join(options.backupDir, `pre-v${target}-${stamp}.db`);
    }
    backupTo(db, backup);
    pruneBackups(options.backupDir, 5);
    log?.info?.(`loci: schema v${from} -> v${target}, snapshot at ${backup}`);
  }

  const steps = [];
  let version = from;
  while (version < target) {
    const step = migrations.find((entry) => entry.from === version);
    if (step === undefined) {
      throw new Error(`no migration from schema v${version} to v${version + 1}`);
    }
    const before = tableCounts(db);
    withTransaction(db, () => {
      step.up(db);
      writeMeta(db, META_KEYS.schemaVersion, String(step.to));
      db.exec(`PRAGMA user_version = ${Number(step.to)}`);
      step.verify?.(db);
    });
    const after = tableCounts(db);
    for (const [table, count] of Object.entries(before)) {
      if ((after[table] ?? 0) < count) {
        throw new Error(`migration v${step.from}->v${step.to} lost rows in ${table}: ${count} -> ${after[table]}`);
      }
    }
    steps.push(`v${step.from}->v${step.to}`);
    version = step.to;
  }

  return { from, to: version, steps, backup };
}

/**
 * Keep the newest `keep` automatic migration backups in a backup directory.
 *
 * 8.6.155: this used to rank only by mtime and to blindly `statSync`/`rmSync` every name matching the automatic
 * backup shape. Copying an old `pre-v22-1000.db` into the backups dir gives it a fresh mtime, so pruning kept that
 * stale copy and deleted the actual newest migration backup (`pre-v30-<epochMs>.db`, oldest mtime) — while
 * `newestBackup`/`listSnapshots` had already moved to embedded-timestamp ranking (8.6.149/8.6.150). A directory whose
 * name merely looks like a backup also made pruning throw EISDIR (after a successful migration backup, inside
 * migrate), and one vanished entry could abort pruning with ENOENT. Now pruning uses the same ranking as
 * `listSnapshots` (embedded epoch ms desc, mtimeMs desc, name desc) restricted to regular automatic `pre-v<N>-<ts>.db`
 * files; non-regular entries and entries that cannot be stat'ed are skipped, and an unreadable backup directory is a
 * silent no-op (pruning is best-effort cleanup and must not fail a migration that already wrote its backup).
 * @param dir - backup directory.
 * @param keep - how many files to retain.
 */
export function pruneBackups(dir, keep = 5) {
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const files = [];
  for (const name of names) {
    const match = /^pre-v\d+-(\d+)\.db$/.exec(name);
    if (!match) continue;
    let info;
    try {
      info = statSync(join(dir, name));
    } catch {
      continue;
    }
    if (!info.isFile()) continue;
    files.push({ name, at: Number(match[1]), mtimeMs: info.mtimeMs });
  }
  files.sort((a, b) => b.at - a.at || b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  for (const file of files.slice(keep)) rmSync(join(dir, file.name), { force: true });
}

/**
 * Replace the live database with a snapshot. Caller must have closed every
 * handle; the WAL and SHM sidecars are removed so the restored file is the
 * whole story.
 * @param dbFile - live database path.
 * @param backupFile - snapshot to restore.
 * @returns the restored path.
 */
export function restoreDatabaseFile(dbFile, backupFile) {
  // 8.6.148: validate BEFORE touching the live database. Previously anything that existed was copied over memory.db
  // and the command reported success — a text file, a foreign SQLite database or a snapshot from a newer build left
  // the store unreadable on the very next command (`file is not a database`).
  validateRestorableBackup(backupFile);
  const target = `${dbFile}.restore-${Date.now()}`;
  copyFileSync(backupFile, target);
  rmSync(dbFile, { force: true });
  rmSync(`${dbFile}-wal`, { force: true });
  rmSync(`${dbFile}-shm`, { force: true });
  copyFileSync(target, dbFile);
  rmSync(target, { force: true });
  return dbFile;
}

/**
 * Decide whether a file is a usable Loci snapshot before `restoreDatabaseFile` replaces the live database with it.
 *
 * Read-only and side-effect free: the candidate must exist as a regular file, open as a SQLite database whose
 * `quick_check` answers `ok`, carry the Loci core `memory` table, and hold a schema version this build can open.
 * Older versions are fine (the next open migrates them like any store); a version newer than SCHEMA_VERSION is
 * refused with the same reasoning `migrate()` uses against downgrades.
 * @param backupFile - candidate snapshot path.
 * @returns the schema version stored in the snapshot.
 */
export function validateRestorableBackup(backupFile) {
  if (!existsSync(backupFile)) throw new Error(`backup not found: ${backupFile}`);
  if (!statSync(backupFile).isFile()) throw new Error(`not a file: ${backupFile}`);
  let db;
  try {
    db = openDatabase({ file: backupFile, readOnly: true });
  } catch (error) {
    throw new Error(`not a SQLite database: ${backupFile} (${String(error?.message ?? error)})`);
  }
  try {
    let check;
    try {
      check = db.prepare('PRAGMA quick_check').get();
    } catch {
      throw new Error(`not a SQLite database: ${backupFile}`);
    }
    const verdict = check === undefined ? undefined : Object.values(check)[0];
    if (verdict !== 'ok') throw new Error(`backup failed SQLite quick_check: ${backupFile}`);
    let core;
    try {
      core = hasCoreTable(db);
    } catch {
      throw new Error(`not a SQLite database: ${backupFile}`);
    }
    if (!core) throw new Error(`not a Loci database: ${backupFile}`);
    const version = databaseVersion(db);
    if (version > SCHEMA_VERSION) {
      throw new Error(`backup schema v${version} is newer than this build (v${SCHEMA_VERSION}); upgrade dsh-loci instead of restoring it`);
    }
    return version;
  } finally {
    closeDatabase(db);
  }
}

/**
 * The newest snapshot in a directory, for `doctor` and the CLI (the default of `rollback` without `--from`).
 *
 * 8.6.149: this used to match only `/^pre-v\d+-\d+\.db$/`, the automatic pre-migration snapshots, so a manual
 * `snapshot --label …` was invisible to a plain `rollback` — fresh home + `snapshot --label manualA` + `snapshots`
 * listing `manualA-….db`, yet `rollback --json` answered `no snapshot found`. And with only migration snapshots it
 * sorted by mtime alone; copies made by `copyFileSync` keep the source mtime, so an old `pre-v22-1000.db` copied last
 * tied with (or beat) `pre-v22-9999999999999.db` and readdir order decided. Every snapshot this plugin writes —
 * auto `pre-v<N>-<epochMs>.db` and manual `<label>-<epochMs>.db` — ends with `-<epochMs>.db`; rank those regular
 * files by that embedded timestamp (then mtime, then name) so the newest snapshot wins regardless of copy order.
 * Anything else in the directory (non-`.db` files, names without the trailing timestamp, directories) is ignored.
 * @param dir - backup directory.
 * @returns the path, or undefined when the directory has no snapshot.
 */
const SNAPSHOT_FILE = /^[A-Za-z0-9._-]+-(\d+)\.db$/;
/**
 * Every snapshot file directly in a backup directory, newest first.
 *
 * 8.6.150: `snapshots` used to print the raw `readdirSync` result — directories, temp files and unrelated `.db`
 * files included, in filesystem order — and its plain output joined names with a literal `\n` (backslash + n)
 * instead of line breaks. This is the single candidate list behind both `snapshots` and `newestBackup`: regular
 * files whose name is `<label>-<epochMs>.db` (manual `Store.snapshot(label)` and automatic `pre-v<N>-<ts>.db`
 * migration backups), ranked by embedded epoch ms descending, then mtime descending, then name descending.
 * @param dir - backup directory.
 * @returns snapshot file names, newest first (empty when the directory is missing or has none).
 */
export function listSnapshots(dir) {
  if (!existsSync(dir)) return [];
  // 8.6.154: a backups path that is not a directory (a stray file named `backups`) used to surface as Node's raw
  // `ENOTDIR: not a directory, scandir '<dir>'` from `snapshots` / plain `rollback`, while `doctor`, `snapshot`,
  // `restore` and both export/import paths already answered `not a directory: <dir>`. An unreadable directory was a
  // raw EACCES as well. State both in the same words here, where every caller of the snapshot list benefits.
  let info;
  try {
    info = statSync(dir);
  } catch (error) {
    throw new Error(`cannot read backups directory: ${dir} (${String(error?.message ?? error)})`);
  }
  if (!info.isDirectory()) throw new Error(`not a directory: ${dir}`);
  let names;
  try {
    names = readdirSync(dir);
  } catch (error) {
    throw new Error(`cannot read backups directory: ${dir} (${String(error?.message ?? error)})`);
  }
  const files = [];
  for (const name of names) {
    const match = SNAPSHOT_FILE.exec(name);
    if (!match) continue;
    let stat;
    try {
      stat = statSync(join(dir, name));
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    files.push({ name, at: Number(match[1]), mtimeMs: stat.mtimeMs });
  }
  files.sort((a, b) => b.at - a.at || b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
  return files.map((file) => file.name);
}

/**
 * The newest snapshot in a directory, for `doctor` and the CLI (the default of `rollback` without `--from`).
 * Empty when `listSnapshots(dir)` is empty; the candidate rules live in `listSnapshots`.
 * @param dir - backup directory.
 * @returns the path, or undefined when the directory has no snapshot.
 */
export function newestBackup(dir) {
  const names = listSnapshots(dir);
  return names.length === 0 ? undefined : join(dir, names[0]);
}

export { databaseVersion, readMeta };

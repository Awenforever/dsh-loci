import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/host/store/migrate.js';
import { SCHEMA_SQL } from '../../src/host/store/schema.js';

/**
 * v20 drops `memory.kind`, and that is the last moment the column exists.
 *
 * The old `loci_write` accepted `kind` and not `class`, so `write()` stored `class: input.class ?? 'episode'`. Every row
 * created through that tool therefore carries kind='rule' or 'procedural' while its class sits at the default — and for those
 * rows the class column says 'episode' because nobody set it, not because anyone chose it.
 *
 * Without the recovery inside migration 20, dropping the column would silently demote every one of them.
 */

/** A v19 store: today's schema, `kind` restored, and one row per shape that can reach the drop. */
function seedV19() {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  db.exec("ALTER TABLE memory ADD COLUMN kind TEXT NOT NULL DEFAULT 'semantic'");
  db.exec('DROP INDEX IF EXISTS ix_memory_scope');
  db.exec('CREATE INDEX IF NOT EXISTS ix_memory_scope ON memory (scope_key, status, kind, updated_at DESC)');

  const insert = db.prepare(
    `INSERT INTO memory (id, revision, kind, scope, scope_key, title, title_norm, body, status, class,
                         flags, valid_from, recorded_at, evidence, pinned, content_hash, created_at, updated_at, hit_sessions)
     VALUES (?, 1, ?, 'global', 'global:', ?, ?, 'b', 'active', ?, '[]', 1, 1, '{}', 0, ?, 1, 1, '[]')`,
  );
  // A rule and a procedure that were written by the tool that never set class.
  insert.run('m_rule', 'rule', 'a rule', 'a rule', 'episode', 'h1');
  insert.run('m_proc', 'procedural', 'a procedure', 'a procedure', 'episode', 'h2');
  // A row someone deliberately classified: its class is not the default, so it must survive untouched.
  insert.run('m_kept', 'rule', 'reclassified on purpose', 'reclassified on purpose', 'procedure', 'h3');
  // An ordinary episode, where the default is the right answer.
  insert.run('m_epi', 'semantic', 'a fact', 'a fact', 'episode', 'h4');

  db.prepare("UPDATE meta SET value = '19' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 19');
  return db;
}

test('a rule that never had a class is recovered before kind is dropped', () => {
  const db = seedV19();
  migrate(db, { quiet: true });

  const classes = Object.fromEntries(
    db.prepare('SELECT id, class FROM memory').all().map((row) => [row.id, row.class]),
  );
  assert.equal(classes.m_rule, 'boundary', 'kind=rule means boundary, and the default was never a choice');
  assert.equal(classes.m_proc, 'procedure', 'kind=procedural means procedure');
  assert.equal(classes.m_epi, 'episode', 'a fact stays an episode');
});

test('a class someone actually set is not overwritten', () => {
  const db = seedV19();
  migrate(db, { quiet: true });

  const kept = db.prepare("SELECT class FROM memory WHERE id = 'm_kept'").get();
  assert.equal(kept.class, 'procedure', 'a deliberate class outranks the kind it was reclassified away from');
});

test('kind is gone from the table afterwards', () => {
  const db = seedV19();
  migrate(db, { quiet: true });

  const columns = db.prepare('PRAGMA table_info(memory)').all().map((row) => row.name);
  assert.equal(columns.includes('kind'), false);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version) > 19, true);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/host/store/migrate.js';
import { SCHEMA_SQL, SCHEMA_VERSION, applySchema } from '../../src/host/store/schema.js';

/**
 * The v12 shape has to be reached two ways, and both have to end in the same place: a brand-new database built
 * from the current DDL, and an existing v11 database carried forward by the migration. Only testing the first
 * would leave every upgrading user on an untested path.
 */

const columnsOf = (db, table) =>
  db
    .prepare(`PRAGMA table_info(${table})`)
    .all()
    .map((row) => row.name);

/**
 * A v11 database: build the full current schema, then take the v12 columns back off and stamp the old version.
 *
 * Doing it this way rather than hand-writing a v11 DDL keeps every other table real — `migrate()` reads counts
 * from tables the memory change has nothing to do with, and a fixture that omits them tests an upgrade path no
 * user has.
 */
const V12_COLUMNS = [
  'class',
  'mu_processed',
  'goal',
  'outcome_key',
  'steps',
  'verify_cmd',
  'strength',
  'exceptions',
  'lineage',
  'aliases',
  'revision_reason',
];

function seedV11(db) {
  db.exec(SCHEMA_SQL);
  // Indexes that name a v12 column block its removal, so they go first.
  db.exec('DROP INDEX IF EXISTS ix_memory_class');
  db.exec('DROP INDEX IF EXISTS ix_memory_goal');
  db.exec('DROP INDEX IF EXISTS ix_memory_outcome');
  for (const column of V12_COLUMNS) {
    db.exec(`ALTER TABLE memory DROP COLUMN ${column}`);
  }
  db.exec('ALTER TABLE memory ADD COLUMN compact_level INTEGER NOT NULL DEFAULT 0');
  // v20 removed `kind` from the shipped schema, so a simulated v11 has to put it back: this fixture exists to exercise the
  // v11 -> v12 backfill, which reads it.
  db.exec("ALTER TABLE memory ADD COLUMN kind TEXT NOT NULL DEFAULT 'semantic'");
  db.prepare("UPDATE meta SET value = '11' WHERE key = 'schema_version'").run();
  // `migrate()` reads the version from `PRAGMA user_version`; the meta row is what the app reports.
  db.exec('PRAGMA user_version = 11');

  const insert = db.prepare(
    `INSERT INTO memory (id, revision, kind, scope, scope_key, title, title_norm, body, status, valid_from,
                         recorded_at, content_hash, mu_born, compact_level, created_at, updated_at)
     VALUES (?, 1, ?, 'global', 'g', ?, ?, ?, 'active', 1, 1, ?, ?, 2, 1, 1)`,
  );
  insert.run('m_epi', 'episodic', 'a failed attempt', 'a failed attempt', 'body', 'h1', 10.5);
  insert.run('m_rule', 'rule', 'do not do that', 'do not do that', 'body', 'h2', 20.5);
  insert.run('m_proc', 'procedural', 'how to do it', 'how to do it', 'body', 'h3', 30.5);
  insert.run('m_sem', 'semantic', 'the port is 55199', 'the port is 55199', 'body', 'h4', 40.5);

  const head = db.prepare('INSERT INTO memory_head (id, ord, revision, status) VALUES (?, ?, ?, ?)');
  for (const row of db.prepare('SELECT ord, id, revision FROM memory').all()) {
    head.run(row.id, row.ord, row.revision, 'active');
  }
}

test('a fresh database has the v12 columns', () => {
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  applySchema(db);

  const columns = columnsOf(db, 'memory');
  for (const name of [
    'class',
    'mu_processed',
    'goal',
    'outcome_key',
    'steps',
    'verify_cmd',
    'strength',
    'exceptions',
    'lineage',
    'aliases',
    'revision_reason',
  ]) {
    assert.ok(columns.includes(name), `fresh schema is missing ${name}`);
  }
  assert.ok(!columns.includes('compact_level'), 'compaction is gone, so its level column should be too');
  db.close();
});

test('the v11 -> v12 migration adds the columns and keeps the rows', () => {
  const db = new DatabaseSync(':memory:');
  seedV11(db);
  migrate(db, { quiet: true });

  const columns = columnsOf(db, 'memory');
  for (const name of ['class', 'mu_processed', 'goal', 'strength', 'aliases']) {
    assert.ok(columns.includes(name), `migration did not add ${name}`);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM memory').get().n, 4, 'rows must survive the migration');
  db.close();
});

test('class is backfilled from kind, and semantic becomes episode rather than boundary', () => {
  const db = new DatabaseSync(':memory:');
  seedV11(db);
  migrate(db, { quiet: true });

  const classes = Object.fromEntries(
    db.prepare('SELECT id, class FROM memory').all().map((row) => [row.id, row.class]),
  );

  assert.equal(classes.m_epi, 'episode', 'episodic -> episode');
  assert.equal(classes.m_rule, 'boundary', 'rule -> boundary');
  assert.equal(classes.m_proc, 'procedure', 'procedural -> procedure');
  // The interesting case: a semantic claim was an observation, and boundary is for something that forbids or
  // requires. Promoting an observation to a constraint would make the upgrade invent authority.
  assert.equal(classes.m_sem, 'episode', 'semantic -> episode, not boundary');
  db.close();
});

test('mu_processed starts at the birth reading, because nothing had been processed yet', () => {
  const db = new DatabaseSync(':memory:');
  seedV11(db);
  migrate(db, { quiet: true });

  const rows = db.prepare('SELECT id, mu_born, mu_processed FROM memory').all();
  for (const row of rows) {
    assert.equal(row.mu_processed, row.mu_born, `${row.id}: mu_processed should equal mu_born`);
  }
  db.close();
});

test('a boundary defaults to hard, not soft', () => {
  const db = new DatabaseSync(':memory:');
  seedV11(db);
  migrate(db, { quiet: true });

  // Defaulting to soft would mean every migrated constraint stops being enforced at the moment of upgrade, and
  // nobody would learn about it from the data.
  const boundary = db.prepare("SELECT strength FROM memory WHERE class = 'boundary'").get();
  assert.equal(boundary.strength, 'hard');
  db.close();
});

test('the schema version is the number the migration claims', () => {
  const db = new DatabaseSync(':memory:');
  seedV11(db);
  migrate(db, { quiet: true });
  // Asserted against the module's own constant, not a literal: the point is that `migrate()` writes the same number the
  // module exports, so a database never claims a version it was not migrated to. Pinning a literal here would only mean
  // every future migration has to edit this test.
  const stored = db.prepare("SELECT value FROM meta WHERE key = 'schema_version'").get();
  assert.equal(Number(stored.value), SCHEMA_VERSION);
  assert.equal(Number(db.prepare('PRAGMA user_version').get().user_version), SCHEMA_VERSION);
  db.close();
});

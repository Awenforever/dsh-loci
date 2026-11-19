import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { migrate } from '../../src/host/store/migrate.js';
import { SCHEMA_SQL, SCHEMA_VERSION } from '../../src/host/store/schema.js';

/**
 * The hit-session set has one shape: `{id, workspace, mu}`.
 *
 * Migration 12→13 first wrote `json_array(source_session)` — bare strings — while every reader and writer used objects
 * and filtered on `typeof hit === 'object'`. The seed was therefore invisible the moment it was written, and the first
 * recorded hit replaced the array entirely, deleting the migration's work. A migration that emits something the same
 * code cannot read is worse than one that emits nothing, because it looks like it succeeded.
 */

const V13_COLUMNS = ['source_session_title', 'hit_sessions'];

/** A v12 database: current schema minus the v13 columns, stamped at 12. */
function seedV12(db) {
  db.exec(SCHEMA_SQL);
  db.exec('DROP INDEX IF EXISTS ix_memory_source_session');
  for (const column of V13_COLUMNS) db.exec(`ALTER TABLE memory DROP COLUMN ${column}`);
  db.prepare("UPDATE meta SET value = '12' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 12');
}

test('migration seeds hit_sessions with objects, not bare strings', () => {
  const db = new DatabaseSync(':memory:');
  seedV12(db);
  db.prepare(
    `INSERT INTO memory (id, revision, kind, scope, scope_key, title, title_norm, body, status, valid_from,
                         recorded_at, content_hash, mu_born, source_session, created_at, updated_at)
     VALUES ('m_old', 1, 'semantic', 'global', 'g', 't', 't', 'b', 'verified', 1, 1, 'h', 1, 'session-v12', 1, 1)`,
  ).run();

  migrate(db, { quiet: true });

  const raw = db.prepare("SELECT hit_sessions FROM memory WHERE id = 'm_old'").get().hit_sessions;
  const hits = JSON.parse(raw);
  assert.equal(hits.length, 1);
  assert.equal(typeof hits[0], 'object', `expected an object element, got ${JSON.stringify(hits[0])}`);
  assert.equal(hits[0].id, 'session-v12', 'the birth session must be recoverable by id');

  assert.equal(SCHEMA_VERSION, 13);
  db.close();
});

test('a store migrated by the buggy version still reads its seeds', async (t) => {
  // Rows already migrated by the first release keep the string shape, so the reader has to accept it rather than wait
  // for a re-migration that will never run.
  const { openTestStore, workspaceFields } = await import('../helpers.mjs');
  const { store, scopes } = openTestStore(t);
  const entry = store.write({
    ...workspaceFields(scopes),
    kind: 'semantic',
    trustSource: 'user',
    title: 't',
    body: 'b',
  }).entry;

  store.db
    .prepare('UPDATE memory SET hit_sessions = ? WHERE id = ?')
    .run(JSON.stringify(['session-legacy']), entry.id);

  const span = store.hitWorkspaces(entry.id);
  assert.equal(span.sessions, 1, 'a legacy string element must still count as a session');

  // And the legacy element must survive a new hit rather than being replaced by it.
  store.recordHit(entry.id, { sessionId: 'session-new', workspace: scopes.workspace });
  const after = JSON.parse(store.db.prepare('SELECT hit_sessions FROM memory WHERE id = ?').get(entry.id).hit_sessions);
  const ids = after.map((hit) => hit.id);
  assert.ok(ids.includes('session-legacy'), 'the migrated seed must not be dropped on the next hit');
  assert.ok(ids.includes('session-new'));
});

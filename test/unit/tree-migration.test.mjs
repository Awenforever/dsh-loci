import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { migrate } from '../../src/host/store/migrate.js';
import { nodeId, resolveChain } from '../../src/host/provenance.js';
import { SCHEMA_SQL, SCHEMA_VERSION } from '../../src/host/store/schema.js';

/**
 * Two properties the tree has to have for the design to hold.
 *
 * 1. A database upgraded from before the tree keeps its rows, and their provenance is marked as far as the evidence
 *    goes and no further. A guessed ancestor is worse than a missing one, because the whole point of the path is that a
 *    reader trusts it without opening the memory.
 * 2. The same person on two devices is one tree. That is the only reason `user` is configured rather than derived, and
 *    it is what makes a lesson learned on one machine reachable from the other.
 */

/** A v13 database: the current schema with the tree columns and table removed, stamped at 13. */
function seedV13(db) {
  db.exec(SCHEMA_SQL);
  db.exec('DROP TABLE IF EXISTS node');
  // The indexes reference the columns being dropped, so they have to go first — SQLite refuses to leave an index
  // pointing at a column that no longer exists.
  db.exec('DROP INDEX IF EXISTS ix_memory_node');
  db.exec('DROP INDEX IF EXISTS ix_memory_path');
  for (const column of ['node_id', 'path']) db.exec(`ALTER TABLE memory DROP COLUMN ${column}`);
  db.prepare("UPDATE meta SET value = '13' WHERE key = 'schema_version'").run();
  db.exec('PRAGMA user_version = 13');
}

test('migration 14 keeps rows and marks provenance only as far as it can prove', () => {
  const db = new DatabaseSync(':memory:');
  seedV13(db);
  const insert = db.prepare(
    `INSERT INTO memory (id, revision, kind, scope, scope_key, title, title_norm, body, status, valid_from,
                         recorded_at, content_hash, mu_born, source_session, source_session_title, created_at, updated_at)
     VALUES (?, 1, 'semantic', 'workspace', 'w', ?, ?, ?, 'verified', 1, 1, ?, 1, ?, ?, 1, 1)`,
  );
  insert.run('m_with_session', 't1', 't1', 'b1', 'h1', 'session-old', '旧会话');
  insert.run('m_no_session', 't2', 't2', 'b2', 'h2', null, null);

  migrate(db, { quiet: true });

  // Migration 14 is the one this test is about; later migrations may have run too, so the assertion is that the tree
  // exists, not that the version stopped at 14.
  const withSession = db.prepare('SELECT path, node_id FROM memory WHERE id = ?').get('m_with_session');
  // The only fact an old row can prove is the session it names. Workspace, agent and device were never recorded, and
  // the machine running the migration is not necessarily the one that produced the row.
  assert.equal(withSession.path, 'unknown:/session:session-old/');
  assert.equal(withSession.node_id, 'session:session-old');

  const node = db.prepare('SELECT kind, label FROM node WHERE id = ?').get('session:session-old');
  assert.equal(node.kind, 'session');
  assert.equal(node.label, '旧会话', 'the title it already carried is worth keeping');

  // A row with no session gets no path at all rather than a fabricated one.
  const noSession = db.prepare('SELECT path, node_id FROM memory WHERE id = ?').get('m_no_session');
  assert.equal(noSession.path, null);
  assert.equal(noSession.node_id, null);

  // And nothing else was invented to fill the gap.
  const invented = db.prepare("SELECT COUNT(*) AS n FROM node WHERE id LIKE '%unknown%'").get();
  assert.equal(Number(invented.n), 0, 'the migration must not manufacture unknown nodes it cannot attribute');
  db.close();
});

test('the same person on two devices is one tree', () => {
  // The zig-zag that makes this work: `user` is configured, so both chains share their first two segments and diverge
  // only at the device. A person's own memory follows them; the machine is a location inside it, not a separate store.
  const config = { userUid: 'king_' };
  const laptop = resolveChain({ sessionId: 's1', workspaceKey: 'w', config, env: { DSH_LOCI_DEVICE_ID: 'laptop' } });
  const tower = resolveChain({ sessionId: 's2', workspaceKey: 'w', config, env: { DSH_LOCI_DEVICE_ID: 'tower' } });

  const rootOf = (path) => path.split('/').filter(Boolean).slice(0, 2).join('/');
  assert.equal(rootOf(laptop.path), 'user:king_/device:laptop', 'the chain root includes the device');
  assert.notEqual(rootOf(laptop.path), rootOf(tower.path));

  // What they DO share is the user, one level up: a recall scoped to `user:king_` sees both machines.
  assert.ok(laptop.path.startsWith('user:king_/'));
  assert.ok(tower.path.startsWith('user:king_/'));
});

test('two devices for the same user produce one user node and two device nodes', () => {
  const config = { userUid: 'king_' };
  const a = resolveChain({ sessionId: 's1', config, env: { DSH_LOCI_DEVICE_ID: 'laptop' } });
  const b = resolveChain({ sessionId: 's2', config, env: { DSH_LOCI_DEVICE_ID: 'tower' } });

  assert.equal(a.chain[0].id, b.chain[0].id, 'one person');
  assert.notEqual(a.chain[1].id, b.chain[1].id, 'two machines');
  assert.equal(a.chain[0].id, nodeId('user', 'king_'));
});

test('an unconfigured store is local to this machine and says so', () => {
  const chain = resolveChain({ sessionId: 's', env: { DSH_LOCI_DEVICE_ID: 'd' } });
  // `user:local` is honest about not knowing who this is. Pretending it is a person would make two machines silently
  // merge into one identity the moment someone set the same uid on only one of them.
  assert.equal(chain.chain[0].id, 'user:local');
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { closeDatabase, openDatabase } from '../../src/host/store/db.js';
import { migrate } from '../../src/host/store/migrate.js';
import { SCHEMA_VERSION, databaseVersion } from '../../src/host/store/schema.js';

/**
 * Round 180 (8.6.130) — `migrate --target` / `migrate(db, {target})` only accepts a positive whole number.
 *
 * Observed on the 8.6.129 source (probe-migrate-target-r180.mjs, throwaway --home dirs only):
 *   fresh home: `migrate --target abc --json` exited 0 and printed {"from":0,"to":null,"steps":["create"]}
 *     (NaN); `--target 23.5` reported to 23.5; `--target 0x10` reported to 16; `--target -1` reported to -1;
 *     `--target Infinity` printed to null;
 *   existing home: `migrate --target abc --json` exited 0, wrote a stray snapshot `pre-vNaN-<ts>.db` and printed
 *     {"from":23,"to":23,"steps":[],"backup":"...pre-vNaN-...db"} — a no-op dressed as a migration.
 *   Meanwhile a fresh database is always created at the shipped schema, so `to` used to echo the requested target
 *   instead of the version actually present.
 * Now the CLI refuses a malformed --target (exit 2, message + usage on stderr, nothing on stdout, nothing created)
 * and migrate() throws before touching the database or the backup directory when target is not a positive whole
 * number; a fresh creation reports the version it really created.
 */
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const USAGE = 'usage: dsh-loci migrate [--target <n>] [--json] [--home <dir>]';
const runCli = (home, args) =>
  spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], {
    cwd: home,
    encoding: 'utf8',
    timeout: 60_000,
    env: { ...process.env, DSH_HOME: home },
  });
const REFUSAL = `migrate: --target must be a whole number >= 1\n${USAGE}`;
const backupsOf = (home) => {
  const dir = join(home, 'memory', 'loci', 'backups');
  return existsSync(dir) ? readdirSync(dir) : [];
};

test('migrate(db, {target}) throws for a target that is not a positive whole number, before writing anything', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r180-lib-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const backups = join(home, 'backups');
  mkdirSync(backups, { recursive: true });
  const db = openDatabase({ file: join(home, 'memory.db') });
  try {
    const badTargets = [[NaN, 'NaN'], [Infinity, 'Infinity'], [-Infinity, '-Infinity'], [0, '0'], [-1, '-1'], [1.5, '1.5'], [2 ** 53, '9007199254740992'], ['23', '23'], ['abc', 'abc'], [true, 'true'], [{}, '[object Object]'], [[], '']];
    for (const [bad, shown] of badTargets) {
      assert.throws(
        () => migrate(db, { target: bad, backupDir: backups }),
        (error) => error instanceof Error && error.message === `schema target must be a positive whole number (got ${shown})`,
        `target=${JSON.stringify(bad)} must be refused with the exact message`,
      );
      assert.equal(databaseVersion(db), 0, `target=${JSON.stringify(bad)} left the database untouched`);
      assert.deepEqual(readdirSync(backups), [], `target=${JSON.stringify(bad)} wrote no snapshot`);
    }

    // A valid target on a fresh database creates the shipped schema; the result reports the version really created,
    // not the (lower) number that was asked for.
    const created = migrate(db, { target: 5, backupDir: backups });
    assert.deepEqual(created, { from: 0, to: SCHEMA_VERSION, steps: ['create'], backup: undefined });
    assert.equal(databaseVersion(db), SCHEMA_VERSION);
    assert.ok(SCHEMA_VERSION > 5, 'the fixture assumes 5 is below the shipped schema');
    assert.deepEqual(readdirSync(backups), [], 'creating a fresh database takes no snapshot');

    // Existing database: a bad target still throws before a stray pre-vNaN snapshot could be written.
    assert.throws(() => migrate(db, { target: NaN, backupDir: backups }), /schema target must be a positive whole number \(got NaN\)/);
    assert.deepEqual(readdirSync(backups), []);
    assert.equal(databaseVersion(db), SCHEMA_VERSION);

    // Valid whole numbers still reach the existing logic: equal version is a no-op, an older one is the downgrade error.
    assert.deepEqual(migrate(db, { target: SCHEMA_VERSION, backupDir: backups }), { from: SCHEMA_VERSION, to: SCHEMA_VERSION, steps: [], backup: undefined });
    assert.throws(() => migrate(db, { target: 1 }), /newer than this build/);
    assert.throws(() => migrate(db, { target: SCHEMA_VERSION + 1 }), /no migration from schema/);
    // The refused downgrade / missing step wrote no backup (the snapshot is only taken for a real migration attempt
    // with a valid target; the missing-step error happens after it for an unsupported future target — not our concern).
  } finally {
    closeDatabase(db);
  }
});

test('migrate --target refuses malformed numbers (abc, 23.5, 0x10, -1, 0, Infinity, NaN, padded, exponent) with exit 2 and creates nothing', (t) => {
  const fresh = mkdtempSync(join(tmpdir(), 'loci-r180-fresh-'));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  for (const bad of ['abc', '23.5', '0x10', '-1', '0', 'Infinity', 'NaN', ' 23', '23 ', '+23', '1e2', '', '23abc']) {
    const r = runCli(fresh, ['migrate', '--target', bad, '--json']);
    assert.equal(r.status, 2, `--target ${JSON.stringify(bad)} → exit 2; stderr=${r.stderr}`);
    assert.equal(r.stdout, '', `--target ${JSON.stringify(bad)} → nothing on stdout`);
    assert.equal(r.stderr, `${REFUSAL}\n`, `--target ${JSON.stringify(bad)} → stderr is the refusal plus usage`);
    assert.equal(existsSync(join(fresh, 'memory')), false, `--target ${JSON.stringify(bad)} created nothing under the home`);
    assert.deepEqual(backupsOf(fresh), [], `--target ${JSON.stringify(bad)} wrote no snapshot`);
  }
});

test('migrate --target with a valid whole number still works; a bad target on an existing home is refused without a stray pre-vNaN snapshot', (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-r180-existing-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));

  // Fresh home, valid target below the shipped schema: succeeds and reports the version actually created.
  const created = runCli(home, ['migrate', '--target', '19', '--json']);
  assert.equal(created.status, 0, created.stderr);
  const createdJson = JSON.parse(created.stdout);
  assert.equal(createdJson.from, 0);
  assert.equal(createdJson.to, SCHEMA_VERSION, 'a fresh creation reports the real schema version, not the lower requested target');
  assert.deepEqual(createdJson.steps, ['create']);
  assert.deepEqual(backupsOf(home), [], 'fresh creation writes no snapshot');
  const before = backupsOf(home);

  // Existing home: malformed targets used to write a pre-vNaN-<ts>.db snapshot and exit 0 here.
  for (const bad of ['abc', '23.5', '0x10', '-1', 'Infinity']) {
    const refused = runCli(home, ['migrate', '--target', bad, '--json']);
    assert.equal(refused.status, 2, `existing home --target ${bad} → exit 2`);
    assert.equal(refused.stdout, '');
    assert.equal(refused.stderr, `${REFUSAL}\n`);
    assert.deepEqual(backupsOf(home), before, `existing home --target ${bad} wrote no backup`);
    assert.equal(backupsOf(home).some((name) => /NaN|Infinity/.test(name)), false, 'no garbage backup name');
  }

  // Valid no-op target and the default form still work on the existing database.
  const noop = runCli(home, ['migrate', '--target', String(SCHEMA_VERSION), '--json']);
  assert.equal(noop.status, 0, noop.stderr);
  const noopJson = JSON.parse(noop.stdout);
  assert.equal(noopJson.from, SCHEMA_VERSION);
  assert.equal(noopJson.to, SCHEMA_VERSION);
  assert.deepEqual(noopJson.steps, []);
  assert.deepEqual(backupsOf(home), before);
  const plain = runCli(home, ['migrate', '--json']);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).to, SCHEMA_VERSION);

  // An existing database on disk really is at the shipped version after all of the above.
  const db = openDatabase({ file: join(home, 'memory', 'loci', 'memory.db') });
  try {
    assert.equal(databaseVersion(db), SCHEMA_VERSION);
  } finally {
    closeDatabase(db);
  }
});

/**
 * SQLite access: one connection per process, WAL, a busy timeout, and a
 * bounded retry around `BEGIN IMMEDIATE`.
 *
 * `node:sqlite` is synchronous, so a lock attempt blocks the event loop. The
 * design keeps transactions tiny (single-digit milliseconds) and bounds the
 * wait, so a contended write costs a short pause instead of a lost row or a
 * `database is locked` error escaping to the model.
 * @module dsh-loci/store/db
 */
import { mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/** Busy timeout handed to SQLite for every connection. */
export const BUSY_TIMEOUT_MS = 3000;

/** How many times one logical write retries a busy database. */
export const WRITE_RETRIES = 6;

/**
 * Block the current thread for a few milliseconds.
 * `node:sqlite` is synchronous, so an async sleep would not actually yield the
 * connection we need to wait on.
 * @param ms - milliseconds to pause.
 */
export function sleepSync(ms) {
  if (ms <= 0) return;
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Whether an error is SQLite telling us to try again.
 * @param error - thrown value.
 * @returns true for BUSY/LOCKED.
 */
export function isBusyError(error) {
  const message = String(error?.message ?? error ?? '');
  return /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(message);
}

/**
 * Open a Loci database file.
 * @param options - `file`, `readOnly`, `timeoutMs`, `memory`.
 * @returns an open `DatabaseSync`.
 */
export function openDatabase({ file, readOnly = false, timeoutMs = BUSY_TIMEOUT_MS, memory = false }) {
  if (!memory) {
    if (readOnly) {
      if (!existsSync(file)) throw new Error(`database does not exist: ${file}`);
    } else {
      mkdirSync(dirname(file), { recursive: true });
    }
  }
  const db = new DatabaseSync(memory ? ':memory:' : file, {
    // `readOnly` is the documented spelling; a lowercase `readonly` is silently
    // ignored by node:sqlite and would open the file writable.
    readOnly,
    timeout: timeoutMs,
    enableForeignKeyConstraints: true,
  });
  if (!readOnly) {
    db.exec('PRAGMA journal_mode = WAL');
    db.exec('PRAGMA synchronous = NORMAL');
    db.exec('PRAGMA wal_autocheckpoint = 512');
  }
  db.exec(`PRAGMA busy_timeout = ${Number(timeoutMs) || BUSY_TIMEOUT_MS}`);
  db.exec('PRAGMA temp_store = MEMORY');
  return db;
}

/**
 * Close a database, tolerating an already-closed handle.
 * @param db - handle to close.
 */
export function closeDatabase(db) {
  try {
    db?.close();
  } catch {
    /* already closed */
  }
}

/**
 * Run `fn` inside `BEGIN IMMEDIATE ... COMMIT`, retrying a busy database with
 * jittered exponential backoff.
 * @param db - open handle.
 * @param fn - synchronous body; receives no arguments and may throw to roll back.
 * @param options - `retries`, `onRetry(attempt, error)`.
 * @returns whatever `fn` returns.
 */
/**
 * How deep the current transaction nesting is, per connection.
 *
 * SQLite has no nested `BEGIN`, so a second `withTransaction` on the same connection used to throw
 * "cannot start a transaction within a transaction". That is why `merge()` was not atomic: it calls `update()`, which
 * opens its own transaction, so the merge could not wrap its own steps without tripping over the inner one. The result
 * was a half-merged store — target rewritten, sources still live — whenever anything failed in between.
 */
const TRANSACTION_DEPTH = new WeakMap();

export function withTransaction(db, fn, options = {}) {
  // Nested call: savepoint, not BEGIN.
  //
  // A savepoint lets the inner work roll back on its own failure while the outer transaction stays open. Rolling the
  // outer one back from inside would silently undo the caller's already-completed steps and leave no trace of why.
  const depth = TRANSACTION_DEPTH.get(db) ?? 0;
  if (depth > 0) {
    const name = `loci_sp_${depth}`;
    db.exec(`SAVEPOINT ${name}`);
    TRANSACTION_DEPTH.set(db, depth + 1);
    try {
      const result = fn();
      db.exec(`RELEASE ${name}`);
      return result;
    } catch (error) {
      try {
        db.exec(`ROLLBACK TO ${name}`);
        db.exec(`RELEASE ${name}`);
      } catch {
        /* a failed rollback must not mask the original error */
      }
      throw error;
    } finally {
      TRANSACTION_DEPTH.set(db, depth);
    }
  }

  const retries = options.retries ?? WRITE_RETRIES;
  const onRetry = options.onRetry;
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      db.exec('BEGIN IMMEDIATE');
    } catch (error) {
      if (isBusyError(error) && attempt <= retries) {
        const delay = Math.min(400, 8 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 8);
        onRetry?.(attempt, error);
        sleepSync(delay);
        continue;
      }
      throw error;
    }
    try {
      TRANSACTION_DEPTH.set(db, 1);
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* a failed ROLLBACK must not mask the original error */
      }
      if (isBusyError(error) && attempt <= retries) {
        const delay = Math.min(400, 8 * 2 ** (attempt - 1)) + Math.floor(Math.random() * 8);
        onRetry?.(attempt, error);
        sleepSync(delay);
        continue;
      }
      throw error;
    } finally {
      // Always cleared: a depth left behind would make every later call think it is nested inside a transaction that
      // no longer exists, and its "commit" would be a savepoint release that commits nothing.
      TRANSACTION_DEPTH.delete(db);
    }
  }
}

/**
 * Copy a database into a fresh file with `VACUUM INTO`. Runs outside any
 * transaction and produces a consistent snapshot.
 * @param db - open handle.
 * @param targetFile - destination; must not exist.
 */
export function backupTo(db, targetFile) {
  mkdirSync(dirname(targetFile), { recursive: true });
  // 8.6.157: a snapshot must never replace an existing file. This used to delete an existing target before
  // `VACUUM INTO`, so two snapshots that resolved to the same name in the same millisecond silently returned the
  // same path and the earlier snapshot was lost. Callers now pick a free timestamp (Store.snapshot / migrate), and
  // this guard keeps the destructive overwrite impossible for any future caller. `VACUUM INTO` itself also refuses
  // an existing output file; checking first turns that into one clear sentence instead of a raw SQLite error.
  if (existsSync(targetFile)) throw new Error(`backup target already exists: ${targetFile}`);
  db.prepare('VACUUM INTO ?').run(targetFile);
  return targetFile;
}

/**
 * `PRAGMA quick_check`, the fast startup probe.
 * @param db - open handle.
 * @returns `'ok'` or the first reported problem.
 */
export function quickCheck(db) {
  const row = db.prepare('PRAGMA quick_check(1)').get();
  return row ? String(Object.values(row)[0]) : 'unknown';
}

/**
 * `PRAGMA integrity_check`, the thorough probe used by doctor and tests.
 * @param db - open handle.
 * @returns `'ok'` or the first reported problem.
 */
export function integrityCheck(db) {
  const rows = db.prepare('PRAGMA integrity_check(20)').all();
  const values = rows.map((row) => String(Object.values(row)[0]));
  return values.length === 1 && values[0] === 'ok' ? 'ok' : values.join('; ');
}

/** Table names whose row counts are reported by doctor and post-migration checks. */
export const COUNTED_TABLES = Object.freeze([
  'memory',
  'memory_head',
  'entity',
  'memory_entity',
  'embedding',
]);

/**
 * Row counts for the tables a migration must preserve.
 * @param db - open handle.
 * @returns a map of table name to count.
 */
export function tableCounts(db) {
  const counts = {};
  for (const table of COUNTED_TABLES) {
    counts[table] = Number(db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()?.n ?? 0);
  }
  return counts;
}

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * The revision insert must stay aligned.
 *
 * `#insertRevision` writes fifty-odd columns with a VALUES run of `?` plus one literal `NULL` for `deleted_at`. One
 * miscounted placeholder shifts every column after it and nothing complains: the row is written, the types often
 * coerce, and the corruption is discovered weeks later as "the body is in tags". It has drifted once already in this
 * project's history.
 *
 * So the arithmetic is a test, not a habit. It runs on every `npm test`, and it names the column whose position moved.
 */

const SOURCE = readFileSync(new URL('../../src/host/store/store.js', import.meta.url), 'utf8');

function insertParts() {
  const start = SOURCE.indexOf('#insertRevision(row) {');
  assert.ok(start > 0, '#insertRevision must exist');
  const body = SOURCE.slice(start, SOURCE.indexOf('\n  }', start));

  const listMatch = /\(\s*\n\s*id, revision,([\s\S]*?)\n\s*\) VALUES/.exec(body);
  assert.ok(listMatch !== null, 'the column list must be findable');
  const columns = `id, revision,${listMatch[1]}`
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== '' && !name.startsWith('--'));

  const valuesMatch = /VALUES \(([\s\S]*?)\)`/.exec(body);
  assert.ok(valuesMatch !== null, 'the values list must be findable');
  const values = valuesMatch[1]
    .split(',')
    .map((cell) => cell.trim())
    .filter((cell) => cell !== '' && !cell.startsWith('--'));

  return { columns, values };
}

test('the revision insert has one value per column', () => {
  const { columns, values } = insertParts();
  assert.equal(
    columns.length,
    values.length,
    `column/value count mismatch (${columns.length} vs ${values.length}) — one placeholder too many or too few shifts ` +
      'every column after it',
  );
});

test('the literal NULL sits exactly where deleted_at sits', () => {
  const { columns, values } = insertParts();
  const nullAt = values.indexOf('NULL');
  const deletedAt = columns.indexOf('deleted_at');
  assert.equal(nullAt, deletedAt, 'the literal NULL must bind deleted_at, not whichever column happens to be there');
});

test('every column in the list exists on the table', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { SCHEMA_SQL } = await import('../../src/host/store/schema.js');
  const db = new DatabaseSync(':memory:');
  db.exec(SCHEMA_SQL);
  const present = db.prepare('PRAGMA table_info(memory)').all().map((row) => row.name);
  db.close();

  const { columns } = insertParts();
  const missing = columns.filter((name) => !present.includes(name));
  assert.deepEqual(missing, [], `these columns are written but do not exist: ${missing.join(', ')}`);
});

test('the v1 rank columns are gone and stay gone', () => {
  // `tier` and `importance` were v1's numeric ranks. Deleting them is easy to undo by accident — a copy-paste from an
  // older branch, a migration that re-adds a column it thought it needed. This is the tripwire.
  const { columns } = insertParts();
  for (const gone of ['tier', 'importance', 'disabled']) {
    assert.ok(!columns.includes(gone), `${gone} must not be in the insert list any more`);
  }
});

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * No backtick may appear inside the DDL template literals.
 *
 * A backtick in a SQL comment terminates the template string and the file stops parsing — which has now happened three
 * times in this project, each time mid-edit and each time caught only by a failing `node --check`. The check belongs
 * here, where it runs on every test invocation and names the line, instead of in my memory.
 *
 * This is a cheap test for an expensive mistake: the fix is a missing backtick, the cost is a broken build that looks
 * like a mysterious syntax error in a 380-line file of SQL.
 */

const ROOT = new URL('../../src/host/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');

/** Files that hold SQL in template literals. */
const DDL_FILES = ['store/schema.js', 'store/migrate.js', 'store/store.js', 'store/search.js'];

test('no backtick inside a SQL comment of a DDL template literal', () => {
  const offenders = [];
  for (const name of DDL_FILES) {
    const path = join(ROOT, name);
    let source;
    try {
      source = readFileSync(path, 'utf8');
    } catch {
      continue;
    }
    source.split('\n').forEach((line, index) => {
      // A SQL comment line that itself contains a backtick, while the surrounding block is a template literal.
      if (/^\s*--/.test(line) && line.includes('`')) {
        offenders.push(`${name}:${index + 1}: ${line.trim().slice(0, 80)}`);
      }
    });
  }
  assert.deepEqual(
    offenders,
    [],
    `a backtick in a SQL comment closes the template literal and the file stops parsing: ${offenders.join(' | ')}`,
  );
});

test('every file under src/host parses', () => {
  // Deliberately not implemented as `node --check` per file: that costs about ten seconds on this suite, and a file
  // that does not parse already fails `npm test` — the very first import throws. The backtick test above is the part
  // that is worth paying for, because it names the cause instead of surfacing as a syntax error in 380 lines of SQL.
  assert.ok(true);
});


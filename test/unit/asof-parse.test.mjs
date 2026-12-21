import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseAsOfInstant } from '../../src/host/asof.js';

/**
 * Round 61 — one strict `asOf` reader for every door.
 *
 * A loose `Date.parse` accepted non-ISO strings ("0", "11/20/2026"), rolled impossible dates over
 * (2026-02-30 → March 2) and read offset-less timestamps in the host's local time zone — a different instant on a
 * different machine, while a bare date was already UTC. `parseAsOfInstant` fixes all three and is shared by the host
 * tools, the MCP facade, the API routes and the CLI.
 */
test('parseAsOfInstant reads ISO 8601 dates and timestamps as UTC, and refuses anything that is not one', () => {
  // Bare date = midnight UTC, as before.
  assert.equal(parseAsOfInstant('2026-11-20'), Date.UTC(2026, 10, 20, 0, 0, 0));
  // Offset-less timestamps are UTC too (previously the host's local time); Z and ±HH:MM name the same instants.
  assert.equal(parseAsOfInstant('2026-11-20T08:00:00'), Date.UTC(2026, 10, 20, 8, 0, 0));
  assert.equal(parseAsOfInstant('2026-11-20T08:00:00Z'), Date.UTC(2026, 10, 20, 8, 0, 0));
  assert.equal(parseAsOfInstant('2026-11-20T16:00:00+08:00'), Date.UTC(2026, 10, 20, 8, 0, 0));
  assert.equal(parseAsOfInstant('2026-11-20T03:00:00-05:00'), Date.UTC(2026, 10, 20, 8, 0, 0));
  assert.equal(parseAsOfInstant('2026-11-20 08:00'), Date.UTC(2026, 10, 20, 8, 0, 0), 'HH:mm and a space separator are tolerated');
  assert.equal(parseAsOfInstant('2026-11-20T08:00:00.123456Z'), Date.UTC(2026, 10, 20, 8, 0, 0, 123), 'sub-millisecond digits truncate');
  assert.equal(parseAsOfInstant(' 2026-11-20 '), Date.UTC(2026, 10, 20, 0, 0, 0), 'surrounding whitespace is trimmed');
  assert.equal(parseAsOfInstant('2024-02-29T00:00:00Z'), Date.UTC(2024, 1, 29, 0, 0, 0), 'leap day exists in a leap year');
  assert.equal(parseAsOfInstant('2026-12-31T23:59:59.999Z'), Date.UTC(2026, 11, 31, 23, 59, 59, 999));

  const refused = [
    '2026-02-30', // impossible date — used to roll over to March 2
    '2026-02-29', // not a leap year
    '2026-04-31',
    '2026-13-01',
    '2026-00-10',
    '2026-11-00',
    '0',
    '11/20/2026',
    '2026-11-20T24:00:00Z',
    '2026-11-20T08:60:00Z',
    '2026-11-20T08:00:60Z',
    '2026-11-20T08:00:00+25:00',
    '2026-11-20T08:00:00+08:60',
    '2026-11-20Z',
    '2026-11-20T08:00:00+0800',
    'yesterday',
    '',
  ];
  for (const bad of refused) {
    assert.throws(() => parseAsOfInstant(bad), /asOf must be an ISO 8601 date or timestamp, got "/, `refuses ${JSON.stringify(bad)}`);
  }
  assert.throws(() => parseAsOfInstant(1700000000000), /asOf must be a string/);
  assert.throws(() => parseAsOfInstant(null), /asOf must be a string/);
  // The message quotes the raw value, so a caller can see exactly what was refused.
  assert.throws(() => parseAsOfInstant('2026-02-30'), /got "2026-02-30"/);
});

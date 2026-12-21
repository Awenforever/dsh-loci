/**
 * Reading an `asOf` instant — one strict parser for every door (host tools, MCP facade, API routes, CLI).
 *
 * `asOf` answers a wall-clock question ("what did we think then"). A loose `Date.parse` is the wrong tool for it:
 * it accepts non-ISO inputs (`"0"`, `"11/20/2026"`), rolls impossible calendar dates over (`2026-02-30` becomes
 * March 2), and reads an offset-less timestamp in the *host's local time zone* — so the same query string named
 * a different instant on a different machine, while a bare date was already forced to UTC. Both would silently
 * answer a question about a different moment than the one asked.
 *
 * Accepted forms (ISO 8601):
 * - `YYYY-MM-DD` — a calendar date; read as 00:00:00.000 UTC, as before.
 * - `YYYY-MM-DDTHH:mm[:ss[.fff…]]` (a space instead of `T` is tolerated) with an optional zone `Z` or `±HH:MM`.
 *   A timestamp without a zone is read as UTC. Fractional seconds beyond milliseconds are truncated.
 *
 * Everything else — impossible dates (`2026-02-30`), out-of-range fields (`25:00`, `+25:00`), non-ISO strings — is
 * refused with `asOf must be an ISO 8601 date or timestamp, got "<raw>"`. A non-string is refused as
 * `asOf must be a string`.
 *
 * @param value - the raw argument.
 * @returns milliseconds since the epoch (UTC).
 */

function fail(raw) {
  throw new Error(`asOf must be an ISO 8601 date or timestamp, got "${raw}"`);
}

const ISO_ASOF = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?([Zz]|[+-]\d{2}:\d{2})?)?$/;
const DAYS_IN_MONTH = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function parseAsOfInstant(value) {
  if (typeof value !== 'string') throw new Error('asOf must be a string');
  const raw = value.trim();
  const match = ISO_ASOF.exec(raw);
  if (match === null) fail(raw);
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12) fail(raw);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const maxDay = month === 2 && leap ? 29 : DAYS_IN_MONTH[month - 1];
  if (day < 1 || day > maxDay) fail(raw);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (hour > 23 || minute > 59 || second > 59) fail(raw);
  const millis = match[7] === undefined ? 0 : Number((match[7] + '000').slice(0, 3));
  let offsetMinutes = 0;
  const zone = match[8];
  if (zone !== undefined && zone !== 'Z' && zone !== 'z') {
    const offsetHours = Number(zone.slice(1, 3));
    const offsetMins = Number(zone.slice(4, 6));
    if (offsetHours > 23 || offsetMins > 59) fail(raw);
    offsetMinutes = (zone[0] === '-' ? -1 : 1) * (offsetHours * 60 + offsetMins);
  }
  // setUTCFullYear avoids Date.UTC's 0..99 → 1900..1999 year mapping; all fields are UTC from here on.
  const instant = new Date(0);
  instant.setUTCFullYear(year, month - 1, day);
  instant.setUTCHours(hour, minute, second, millis);
  const utc = instant.getTime() - offsetMinutes * 60_000;
  if (!Number.isFinite(utc)) fail(raw);
  return utc;
}

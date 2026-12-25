import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 147 (8.6.100) — MCP `loci_search` gains an optional `asOf` (ISO 8601 date or timestamp, string): the same
 * as-of view the host tools / CLI search / `/loci search` already had, behind the shared strict `parseAsOfInstant`.
 *  - omitted / null → present-time search exactly as before (no header change);
 *  - given → the revision that was current at that instant is searched and returned (a title edited an hour later
 *    shows the old title), the first line says ` · as of <ISO>` (normalised to ISO UTC), so a past answer cannot be
 *    read as the present;
 *  - works with the existing `class` / `tags` / `limit` / `cursor` arguments (AND); a cursor under asOf continues the
 *    same as-of query;
 *  - procedure branch hints are NOT attached to an as-of answer (the branch forest is the live one; mixing two
 *    moments would mislead) — present-time procedure hits still carry them;
 *  - bad / impossible / non-string values are refused with the parser's message (isError true), never silently
 *    ignored.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);

function setup(t) {
  const clock = { now: Date.UTC(2026, 11, 24, 12, 0, 0) }; // 2026-12-24T12:00:00Z
  const h = openTestStore(t, {}, { now: () => clock.now });
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const e1 = h.store.write({ ...fields, class: 'episode', title: 'rollout window v1', body: 'first rollout window is tuesday r147marker.', tags: ['deploy'], evidence: { quote: 'p1' } }).entry;
  const e2 = h.store.write({ ...fields, class: 'episode', title: 'rollout other note', body: 'unrelated rollout note r147marker.', tags: ['misc'], evidence: { quote: 'p2' } }).entry;
  const p1 = h.store.write({ ...fields, class: 'procedure', title: 'procedure rollout one', body: 'rollout steps one r147marker.', tags: ['deploy'], goal: 'rollout safely r147', whenCondition: 'staging', outcomeKey: 'rollout green', steps: ['a'], verifyCmd: 'node --version', evidence: { quote: 'p3' } }).entry;
  const p2 = h.store.write({ ...fields, class: 'procedure', title: 'procedure rollout two', body: 'rollout steps two r147marker.', tags: ['deploy'], goal: 'rollout safely r147', whenCondition: 'production', outcomeKey: 'rollout green', steps: ['b'], verifyCmd: 'node --version', evidence: { quote: 'p4' } }).entry;
  clock.now += 3_600_000;
  h.store.update(e1.id, { title: 'rollout window v2', body: 'second rollout window is wednesday r147marker.' });
  h.store.close();
  return { ...h, e1, e2, p1, p2 };
}

function mcpRun(home, calls, withList = false) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r147-test', version: '0' } } };
  const list = withList ? [{ jsonrpc: '2.0', id: 2, method: 'tools/list' }] : [];
  const input = [hello, ...list, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_search', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}

test('MCP loci_search schema carries the additive asOf string; present-time calls are unchanged; an asOf call reads the revision current then, says so in the header, and drops live branch hints', (t) => {
  const h = setup(t);
  const first = mcpRun(h.home, [
    [3, { query: 'r147marker', limit: 20 }],
    [4, { query: 'r147marker', asOf: '2026-12-24T12:30:00Z', limit: 20 }],
    [5, { query: 'r147marker', asOf: null, limit: 20 }],
  ], true);
  const tool = first.msgs.find((m) => m.id === 2).result.tools.find((x) => x.name === 'loci_search');
  assert.deepEqual(tool.inputSchema.properties.asOf, { type: 'string', description: 'ISO 8601 date or timestamp; returns the memories that were current at that instant instead of now.' });
  assert.deepEqual(tool.inputSchema.properties.class.enum, ['episode', 'boundary', 'procedure'], 'existing class filter intact');
  assert.deepEqual(tool.inputSchema.required, ['query'], 'asOf is optional');
  assert.ok(tool.description.includes('asOf'), 'description mentions the as-of read');
  assert.deepEqual(tool.inputSchema.properties.tags, { type: 'array', items: { type: 'string' }, description: 'Only entries carrying every named tag (all must be present).' }, 'existing tags property intact');

  // present-time: exactly as before — no as-of note; episode shows its current title v2; procedures carry the live hint
  const now = first.textOf(3);
  assert.equal(first.isError(3), false, now);
  assert.equal(now.split('\n')[0], 'total=4 returned=4 hasMore=false', 'present header has no as-of note');
  assert.deepEqual(hitIds(now).sort(), [h.e1.id, h.e2.id, h.p1.id, h.p2.id].sort());
  assert.ok(now.includes('rollout window v2'), 'present head title:\n' + now);
  assert.equal(now.includes('rollout window v1'), false);
  assert.ok(now.includes('branches: 2 live under this goal'), 'present-time procedure hits keep their branch hint:\n' + now);
  assert.ok(now.includes('procedure rollout one') && now.includes('procedure rollout two'));

  // asOf 12:30Z (between the write and the 13:00Z edit): revision 1 is current then
  const past = first.textOf(4);
  assert.equal(first.isError(4), false, past);
  assert.equal(past.split('\n')[0], 'total=4 returned=4 hasMore=false · as of 2026-12-24T12:30:00.000Z');
  assert.deepEqual(hitIds(past).sort(), [h.e1.id, h.e2.id, h.p1.id, h.p2.id].sort(), 'same four entries existed at 12:30Z');
  assert.ok(past.includes('rollout window v1'), 'as-of reads the old title:\n' + past);
  assert.equal(past.includes('rollout window v2'), false, 'present title is not shown in the as-of answer');
  assert.ok(past.includes('first rollout window is tuesday r147marker.'), 'as-of snippet is the old body');
  assert.equal(past.includes('second rollout window is wednesday'), false, 'present body absent from the past answer');
  assert.equal(past.includes('live under this goal'), false, 'no live branch hint on an as-of answer:\n' + past);
  assert.equal(past.includes('branches:'), false);

  // asOf: null means present-time (no as-of note, current title)
  const nullAsOf = first.textOf(5);
  assert.equal(first.isError(5), false, nullAsOf);
  assert.equal(nullAsOf.split('\n')[0], 'total=4 returned=4 hasMore=false');
  assert.ok(nullAsOf.includes('rollout window v2'));
  // earlier as-of (14:00Z, after the edit) shows the new title again
  const after = mcpRun(h.home, [[6, { query: 'r147marker', asOf: '2026-12-24T14:00:00Z', limit: 20 }]]);
  assert.equal(after.isError(6), false, after.textOf(6));
  assert.equal(after.textOf(6).split('\n')[0], 'total=4 returned=4 hasMore=false · as of 2026-12-24T14:00:00.000Z');
  assert.ok(after.textOf(6).includes('rollout window v2'));
});

test('MCP loci_search asOf follows the shared strict parser (offset form / bare date) and combines with class and tags', (t) => {
  const h = setup(t);
  const run = mcpRun(h.home, [
    [3, { query: 'r147marker', asOf: '2026-12-24T12:30:00Z', limit: 20 }],
    [4, { query: 'r147marker', asOf: '2026-12-24T21:30:00+09:00', limit: 20 }],
    [5, { query: 'r147marker', asOf: '2026-12-24T12:30:00', limit: 20 }],
    [6, { query: 'r147marker', asOf: '2026-12-24', limit: 20 }],
    [7, { query: 'r147marker', asOf: '2026-12-24T12:30:00Z', tags: ['deploy'], class: 'procedure', limit: 20 }],
    [8, { query: 'r147marker', asOf: '2026-12-24T12:30:00Z', tags: ['deploy'], limit: 20 }],
    [9, { query: 'r147marker', asOf: '2020-01-01', limit: 20 }],
  ]);
  const z = run.textOf(3);
  const offset = run.textOf(4);
  assert.equal(run.isError(4), false, offset);
  assert.equal(offset.split('\n')[0], 'total=4 returned=4 hasMore=false · as of 2026-12-24T12:30:00.000Z', '+09:00 offset normalised to the same UTC instant');
  assert.equal(offset, z, 'a +09:00 spelling of the same instant gives the identical answer');
  const noZone = run.textOf(5);
  assert.equal(run.isError(5), false, noZone);
  assert.equal(noZone.split('\n')[0], 'total=4 returned=4 hasMore=false · as of 2026-12-24T12:30:00.000Z', 'offset-less timestamp is UTC');
  assert.equal(noZone, z);
  const midnight = run.textOf(6);
  assert.equal(run.isError(6), false, midnight);
  assert.equal(midnight.split('\n')[0], 'total=0 returned=0 hasMore=false · as of 2026-12-24T00:00:00.000Z', 'bare date = 00:00 UTC, before anything was written');
  assert.deepEqual(hitIds(midnight), []);

  const combo = run.textOf(7);
  assert.equal(run.isError(7), false, combo);
  assert.equal(combo.split('\n')[0], 'total=2 returned=2 hasMore=false · as of 2026-12-24T12:30:00.000Z', 'header carries as-of note; class/tags narrow silently (same header shape as present MCP search)');
  assert.deepEqual(hitIds(combo).sort(), [h.p1.id, h.p2.id].sort(), 'asOf + tags deploy + class procedure → the two procedures');
  assert.equal(combo.includes('live under this goal'), false);
  const tagged = run.textOf(8);
  assert.equal(run.isError(8), false, tagged);
  assert.deepEqual(hitIds(tagged).sort(), [h.e1.id, h.p1.id, h.p2.id].sort(), 'asOf + tags deploy → episode (then v1) + two procedures');
  const before = run.textOf(9);
  assert.equal(run.isError(9), false, before);
  assert.equal(before.split('\n')[0], 'total=0 returned=0 hasMore=false · as of 2020-01-01T00:00:00.000Z');
  assert.deepEqual(hitIds(before), []);
});

test('MCP loci_search refuses bad asOf values with the shared parser messages (isError), and an as-of search paginates with its cursor', (t) => {
  const h = setup(t);
  const run = mcpRun(h.home, [
    [3, { query: 'r147marker', asOf: 'not-a-date' }],
    [4, { query: 'r147marker', asOf: '2026-02-30' }],
    [5, { query: 'r147marker', asOf: 12345 }],
    [6, { query: 'r147marker', asOf: '' }],
    [7, { query: 'r147marker', asOf: '2026-12-24T25:00:00Z' }],
    [8, { query: 'r147marker', asOf: '2026-12-24T12:30:00Z', limit: 2 }],
  ]);
  assert.equal(run.isError(3), true);
  assert.equal(run.textOf(3), 'asOf must be an ISO 8601 date or timestamp, got "not-a-date"');
  assert.equal(run.isError(4), true);
  assert.equal(run.textOf(4), 'asOf must be an ISO 8601 date or timestamp, got "2026-02-30"', 'impossible date refused, not rolled over');
  assert.equal(run.isError(5), true);
  assert.equal(run.textOf(5), 'asOf must be a string');
  assert.equal(run.isError(6), true);
  assert.equal(run.textOf(6), 'asOf must be an ISO 8601 date or timestamp, got ""');
  assert.equal(run.isError(7), true);
  assert.equal(run.textOf(7), 'asOf must be an ISO 8601 date or timestamp, got "2026-12-24T25:00:00Z"');

  const page1 = run.textOf(8);
  assert.equal(run.isError(8), false, page1);
  assert.equal(page1.split('\n')[0], 'total=4 returned=2 hasMore=true · as of 2026-12-24T12:30:00.000Z');
  const cursor = page1.match(/^next cursor: (\S+)$/m);
  assert.ok(cursor, 'next cursor present:\n' + page1);
  const ids1 = hitIds(page1);
  assert.equal(ids1.length, 2);
  // the same asOf + cursor continues the same past query
  const second = mcpRun(h.home, [[9, { query: 'r147marker', asOf: '2026-12-24T12:30:00Z', limit: 2, cursor: cursor[1] }]]);
  const page2 = second.textOf(9);
  assert.equal(second.isError(9), false, page2);
  assert.equal(page2.split('\n')[0], 'total=4 returned=2 hasMore=false · as of 2026-12-24T12:30:00.000Z');
  const ids2 = hitIds(page2);
  assert.equal(ids2.length, 2);
  assert.equal(ids2.some((id) => ids1.includes(id)), false, 'second page does not repeat the first page');
  assert.deepEqual([...ids1, ...ids2].sort(), [h.e1.id, h.e2.id, h.p1.id, h.p2.id].sort(), 'two pages cover all four as-of hits');
  assert.ok(page1.includes('rollout window v1'));
});

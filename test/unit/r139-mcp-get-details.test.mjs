import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 139 (8.6.95) — MCP `loci_get` carries the remaining detail lines the host prints with the same wording:
 *  - a boundary's explicit `exceptions:` and its `lineage:` (body-algebra record), after `strength:` — an external agent
 *    applying a rule needs to know where it does not apply;
 *  - the `evidence:` line names the recording session (` (session …)`) when one is stored;
 *  - a multi-revision entry lists each revision under `history: N revisions`: `- r1 superseded <from>→<to> → <successor>`.
 * Existing MCP class-field wording (goal:/when:/steps:/outcomeKey:/verifyCmd:/constraint:/strength:/situation: …) is
 * deliberately kept: it is the facade's documented shape pinned by mcp.test.mjs. Added lines are additive.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));

function runServer(home, calls) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r139-test', version: '0' } } };
  const input = [hello, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_get', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}

test('MCP loci_get prints boundary exceptions and lineage, the evidence session suffix, and per-revision history lines — identical to the host', async (t) => {
  const clock = { now: Date.UTC(2026, 11, 24, 12, 0, 0) };
  const h = openTestStore(t, {}, { now: () => clock.now });
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const lineage = { derivesFrom: 'boundary:r139-source', reason: 'r139 lineage test', operation: 'merge' };
  const boundary = h.store.write({
    ...fields, class: 'boundary', title: 'r139 boundary details', body: 'Boundary body about r139detail.',
    whenCondition: 'before migrating', strength: 'soft', exceptions: ['except one', 'except two'], lineage,
    evidence: { quote: 'observed boundary' }, sourceSession: 'sess-r139',
  }).entry;
  assert.deepEqual(boundary.exceptions, ['except one', 'except two']);
  assert.deepEqual(boundary.lineage, lineage, 'fixture: lineage stored on the boundary');
  const episode = h.store.write({ ...fields, class: 'episode', title: 'r139 episode history', body: 'First version about r139detail.', evidence: { quote: 'observed episode' }, sourceSession: 'sess-r139' }).entry;
  clock.now += 3_600_000;
  h.store.update(episode.id, { body: 'Second version about r139detail.', evidence: { quote: 'observed episode v2' } });
  clock.now += 3_600_000;
  h.store.update(episode.id, { body: 'Third version about r139detail.', evidence: { quote: 'observed episode v3' } });
  const plain = h.store.write({ ...fields, class: 'episode', title: 'r139 plain', body: 'Plain entry about r139detail.', evidence: { quote: 'plain observed' } }).entry;
  assert.equal(h.store.get(episode.id, { includeHistory: true }).history.length, 3);
  assert.ok(plain.sourceSession === null || plain.sourceSession === undefined, 'fixture: plain entry has no source session');

  // --- host rendering for parity ---
  const tools = Object.fromEntries(createTools({ store: h.store, config: (k) => DEFAULTS[k], log: undefined, hostVersion: 'x' }).map((tool) => [tool.name, tool]));
  const exec = fakeExec('r139-session', h.home);
  const hostText = async (args) => tools.loci_get.output.render({}, await tools.loci_get.execute(args, exec))[0].text;
  const hostBoundary = (await hostText({ id: boundary.id })).split('\n');
  const hostEpisode = (await hostText({ id: episode.id })).split('\n');
  const hostPlain = (await hostText({ id: plain.id })).split('\n');
  h.store.close();
  const mcp = runServer(h.home, [[2, { id: boundary.id }], [3, { id: episode.id }], [4, { id: plain.id }]]);
  for (const id of [2, 3, 4]) assert.equal(mcp.isError(id), false, mcp.textOf(id));

  // --- boundary: exceptions after strength, lineage after exceptions, evidence with session suffix ---
  const b = mcp.textOf(2).split('\n');
  assert.ok(b[0].includes('@1 · boundary · active'), 'header: ' + b[0]);
  const strengthAt = b.indexOf('strength: soft');
  const exceptionsAt = b.findIndex((l) => l.startsWith('exceptions: '));
  const lineageAt = b.findIndex((l) => l.startsWith('lineage: '));
  assert.ok(strengthAt > 0 && exceptionsAt === strengthAt + 1 && lineageAt === exceptionsAt + 1, 'order: strength → exceptions → lineage:\n' + b.slice(strengthAt, lineageAt + 2).join('\n'));
  assert.equal(b[exceptionsAt], 'exceptions: except one; except two');
  assert.equal(b[exceptionsAt], hostBoundary.find((l) => l.startsWith('exceptions: ')), 'exceptions line identical to the host');
  assert.ok(b[lineageAt].startsWith('lineage: {"derivesFrom":"boundary:r139-source"'), 'lineage JSON line: ' + b[lineageAt]);
  assert.equal(b[lineageAt], hostBoundary.find((l) => l.startsWith('lineage: ')), 'lineage line identical to the host');
  assert.ok(b.includes('constraint: before migrating'), 'existing MCP wording for the constraint is kept');
  assert.ok(b.includes('evidence: “observed boundary” (session sess-r139)'), 'evidence line names the recorded session');
  assert.equal(b.find((l) => l.startsWith('evidence: ')), hostBoundary.find((l) => l.startsWith('evidence: ')), 'evidence line identical to the host');
  assert.ok(b.indexOf('evidence: “observed boundary” (session sess-r139)') > lineageAt, 'evidence follows the class fields');

  // --- multi-revision episode: history count plus one bullet per revision, same lines as the host ---
  const e = mcp.textOf(3).split('\n');
  assert.ok(e[0].includes('@3 · episode · active'), 'header: ' + e[0]);
  const historyAt = e.indexOf('history: 3 revisions');
  assert.ok(historyAt > 0, 'history header present:\n' + e.slice(-8).join('\n'));
  const bullets = e.slice(historyAt + 1);
  assert.equal(bullets.length, 3, 'one bullet per revision');
  assert.match(bullets[0], /^- r1 superseded \d{4}-\d{2}-\d{2}→\d{4}-\d{2}-\d{2} → .+@2$/, 'first revision closed and points at its successor: ' + bullets[0]);
  assert.match(bullets[1], /^- r2 superseded \d{4}-\d{2}-\d{2}→\d{4}-\d{2}-\d{2} → .+@3$/, 'second revision closed and points at its successor: ' + bullets[1]);
  assert.match(bullets[2], /^- r3 active \d{4}-\d{2}-\d{2}→now$/, 'current revision open-ended: ' + bullets[2]);
  assert.deepEqual(bullets, hostEpisode.filter((l) => l.startsWith('- r')), 'history bullets identical to the host');
  assert.ok(e.includes('evidence: “observed episode v3” (session sess-r139)'), 'episode evidence line carries the session suffix');
  assert.equal(e.find((l) => l.startsWith('evidence: ')), hostEpisode.find((l) => l.startsWith('evidence: ')));

  // --- plain single-revision entry without a session: evidence unchanged, no history bullets, no boundary fields ---
  const p = mcp.textOf(4).split('\n');
  assert.ok(p.includes('evidence: “plain observed”'), 'evidence without a stored session keeps its old form');
  assert.equal(p.find((l) => l.startsWith('evidence: ')), hostPlain.find((l) => l.startsWith('evidence: ')));
  assert.equal(p.some((l) => l.startsWith('- r') || l.startsWith('history: ')), false, 'single-revision entry lists no history');
  assert.equal(p.some((l) => l.startsWith('exceptions: ') || l.startsWith('lineage: ')), false, 'episode prints no boundary fields');
});

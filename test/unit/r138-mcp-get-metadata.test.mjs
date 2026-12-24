import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 138 (8.6.94) — MCP `loci_get` carries the same entry metadata the host's `loci_get` prints: when it was saved,
 * how long it is valid, whether it is pinned, its tags and its source citation. Before this round the facade printed
 * only id/class/status, title, origin, flags and body — an external agent judging whether a remembered fact still
 * applies had no dates, no tags, no citation. Lines are printed in the host's order and wording (saved/valid after the
 * title, pinned after origin, tags/source after the flags block and before the body); `field === absent` prints nothing.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));

function runServer(home, calls) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r138-test', version: '0' } } };
  const input = [hello, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_get', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const run = spawnSync(process.execPath, [SERVER, '--home', home, '--cwd', home], { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}

test('MCP loci_get prints saved / valid / pinned / tags / source in host order and wording (current and historical reads), omitting what the entry does not carry', async (t) => {
  const clock = { now: Date.UTC(2026, 11, 24, 12, 0, 0) };
  const h = openTestStore(t, {}, { now: () => clock.now });
  const fields = { ...workspaceFields(h.scopes), trustSource: 'tool', status: 'active' };
  const written = h.store.write({ ...fields, class: 'episode', title: 'r138 mcp metadata parity', body: 'First version body about r138parity.', tags: ['deploy', 'cache'], sourceRef: 'runbook §4', evidence: { quote: 'observed r138' } }).entry;
  h.store.setPinned(written.id, true, 'panel');
  assert.equal(h.store.get(written.id).entry.pinned, true);
  clock.now += 3_600_000;
  h.store.update(written.id, { body: 'Second version body about r138parity.', tags: ['deploy', 'cache', 'release'], sourceRef: 'runbook §5' });
  const plain = h.store.write({ ...fields, class: 'episode', title: 'r138 plain', body: 'Plain body with nothing extra.' }).entry;
  assert.equal(plain.sourceRef, null);
  assert.deepEqual(plain.tags, []);
  // --- host rendering of the same reads (for line-by-line parity) ---
  const tools = Object.fromEntries(createTools({ store: h.store, config: (k) => DEFAULTS[k], log: undefined, hostVersion: 'x' }).map((tool) => [tool.name, tool]));
  const exec = fakeExec('r138-session', h.home);
  const hostText = async (args) => tools.loci_get.output.render({}, await tools.loci_get.execute(args, exec))[0].text;
  const hostCurrent = (await hostText({ id: written.id })).split('\n');
  const hostRev1 = (await hostText({ id: written.id, revision: 1 })).split('\n');
  const hostPlain = (await hostText({ id: plain.id })).split('\n');
  h.store.close();
  const mcp = runServer(h.home, [[2, { id: written.id }], [3, { id: written.id, revision: 1 }], [4, { id: plain.id }]]);
  assert.equal(mcp.isError(2), false, mcp.textOf(2));
  assert.equal(mcp.isError(3), false, mcp.textOf(3));
  assert.equal(mcp.isError(4), false, mcp.textOf(4));

  // --- current read: all five metadata lines, in host order and identical to the host's wording ---
  const cur = mcp.textOf(2).split('\n');
  assert.ok(cur[0].includes('@2 · episode · active'), 'header: ' + cur[0]);
  assert.equal(cur[1], 'r138 mcp metadata parity');
  assert.match(cur[2], /^saved: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/, 'saved line with local date-time');
  assert.match(cur[3], /^valid: \d{4}-\d{2}-\d{2} → now$/, 'valid line open-ended');
  assert.equal(cur[4], 'pinned');
  assert.equal(cur[5], 'tags: deploy, cache, release');
  assert.equal(cur[6], 'source: runbook §5');
  assert.equal(cur[7], '', 'blank line before the body');
  assert.equal(cur[8], 'Second version body about r138parity.');
  for (const prefix of ['saved: ', 'valid: ', 'tags: ', 'source: ']) {
    assert.deepEqual(cur.filter((l) => l.startsWith(prefix)), hostCurrent.filter((l) => l.startsWith(prefix)), `MCP and host print identical ${prefix.trim()} line(s)`);
  }
  assert.equal(cur.includes('pinned'), true);
  assert.equal(hostCurrent.includes('pinned'), true);
  assert.ok(cur.indexOf('saved: ') < cur.indexOf('pinned') && cur.indexOf('pinned') < cur.indexOf('tags: deploy, cache, release') && cur.indexOf('tags: deploy, cache, release') < cur.indexOf('source: runbook §5') && cur.indexOf('source: runbook §5') < cur.indexOf('Second version body about r138parity.'), 'metadata precedes the body in host order');
  assert.ok(cur.includes('evidence: “observed r138”'), 'evidence line still present');
  assert.ok(cur.includes('history: 2 revisions'), 'history count still present');

  // --- historical read (revision 1): first revision's body/tags/source, closed validity interval, earlier saved time ---
  const rev1 = mcp.textOf(3).split('\n');
  assert.ok(rev1[0].includes('@1 · episode · superseded'), 'header: ' + rev1[0]);
  assert.notEqual(rev1.find((l) => l.startsWith('saved: ')), cur.find((l) => l.startsWith('saved: ')), 'saved time differs between revisions (1 hour apart in the fixture clock)');
  assert.match(rev1.find((l) => l.startsWith('valid: ')), /^valid: \d{4}-\d{2}-\d{2} → \d{4}-\d{2}-\d{2}$/, 'closed validity interval, not "now"');
  assert.equal(rev1.includes('tags: deploy, cache'), true, 'first revision tags');
  assert.equal(rev1.includes('source: runbook §4'), true, 'first revision source');
  assert.equal(rev1.includes('First version body about r138parity.'), true);
  assert.equal(rev1.includes('Second version body about r138parity.'), false);
  for (const prefix of ['saved: ', 'valid: ', 'tags: ', 'source: ']) {
    assert.deepEqual(rev1.filter((l) => l.startsWith(prefix)), hostRev1.filter((l) => l.startsWith(prefix)), `revision 1: MCP and host print identical ${prefix.trim()} line(s)`);
  }
  // Pinned state is a property of the entry row (like archivedAt), so a historical read shows today's pinned state.
  assert.equal(rev1.includes('pinned'), hostRev1.includes('pinned'), 'pinned line agrees with the host for the same historical read');

  // --- plain entry: saved/valid always shown; no pinned / tags / source lines when absent; compact shape kept ---
  const pl = mcp.textOf(4).split('\n');
  assert.ok(pl[0].includes('@1 · episode · active'));
  assert.match(pl[2], /^saved: /);
  assert.match(pl[3], /^valid: .* → now$/);
  assert.equal(pl[4], '', 'blank line directly before body when nothing else is carried');
  assert.equal(pl[5], 'Plain body with nothing extra.');
  assert.equal(pl.some((l) => l === 'pinned' || l.startsWith('tags: ') || l.startsWith('source: ')), false, 'absent metadata prints no line');
  for (const prefix of ['saved: ', 'valid: ']) {
    assert.deepEqual(pl.filter((l) => l.startsWith(prefix)), hostPlain.filter((l) => l.startsWith(prefix)), `plain entry: identical ${prefix.trim()} line(s)`);
  }
});

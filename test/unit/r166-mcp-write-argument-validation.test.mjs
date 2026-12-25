import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore } from '../helpers.mjs';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';

/**
 * Round 166 (8.6.117) — MCP `loci_write` (mutating, only with --allow-write) validates the remaining schema-shaped
 * inputs before any field checks or store.write:
 *   scope: when present and not null, workspace / project / global (the legacy `session` alias is still accepted and
 *          maps to workspace); anything else -> "scope must be one of workspace, project, global". Previously an
 *          unknown scope fell back silently to workspace — a typo wrote the proposal into the wrong scope.
 *   strength: when present and not null, hard / soft / advisory; anything else -> "strength must be one of hard, soft,
 *          advisory". Previously an unknown strength silently became hard (a stronger rule than asked for).
 *   tags / entities: when present and not null, arrays; anything else -> "tags must be an array of strings" /
 *          "entities must be an array of strings". Previously a string tag list was silently dropped to [].
 * Absent / null keep the old defaults (workspace, hard, []); array element handling is unchanged. Every refusal is
 * isError true with the exact sentence and nothing is written. The read-only refusal message is checked first.
 */
const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));
const M_SCOPE = 'scope must be one of workspace, project, global';
const M_STRENGTH = 'strength must be one of hard, soft, advisory';
const M_TAGS = 'tags must be an array of strings';
const M_ENTITIES = 'entities must be an array of strings';

function mcpWriteRun(home, calls, allowWrite = true) {
  const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'r166-test', version: '0' } } };
  const input = [hello, { jsonrpc: '2.0', id: 2, method: 'tools/list' }, ...calls.map(([id, args]) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'loci_write', arguments: args } }))].map((m) => JSON.stringify(m)).join('\n') + '\n';
  const args = [SERVER, '--home', home, '--cwd', home];
  if (allowWrite) args.push('--allow-write');
  const run = spawnSync(process.execPath, args, { input, encoding: 'utf8', timeout: 30_000, env: { ...process.env, DSH_HOME: home } });
  assert.equal(run.error, undefined, String(run.error ?? ''));
  assert.equal(run.status, 0, 'server exits cleanly on stdin close: ' + run.stderr.slice(0, 300));
  const msgs = run.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => JSON.parse(l));
  return { msgs, textOf: (id) => msgs.find((m) => m.id === id)?.result?.content?.[0]?.text ?? '', isError: (id) => msgs.find((m) => m.id === id)?.result?.isError };
}
function openAgain(home) {
  const memoryRoot = ensureMemoryRoot(join(home, 'memory', 'loci'));
  return new Store({ memoryRoot, paths: layout(memoryRoot), config: effectiveConfig({ home }), pluginVersion: '8.6.117' });
}

test('MCP loci_write refuses invalid scope / strength / tags / entities exactly (isError true) and writes NOTHING for them; valid scope values, the legacy session alias, default/null handling and array tags/entities still work and land with the right fields', (t) => {
  const opened = openTestStore(t);
  const home = opened.home;
  opened.store.close();
  const base = { class: 'boundary', title: 'r166 boundary', body: 'r166marker body', evidence: 'r166 evidence', constraint: 'must r166 behave' };
  const badScope = ['workspce', '', 'Workspace', 5, true, {}, []];
  const badStrength = ['medium', '', 'HARD', 5, true, {}, []];
  const badTags = ['deploy', 5, true, {}, { deploy: true }];
  const badEntities = ['r166', 5, true, {}, { r: 1 }];
  const calls = [
    ...badScope.map((v, i) => [100 + i, { ...base, scope: v }]),
    ...badStrength.map((v, i) => [110 + i, { ...base, strength: v }]),
    ...badTags.map((v, i) => [120 + i, { ...base, tags: v }]),
    ...badEntities.map((v, i) => [130 + i, { ...base, entities: v }]),
    // valid writes after the refusals
    [3, { ...base, title: 'r166 default', tags: ['deploy'] }],
    [4, { ...base, title: 'r166 session alias', scope: 'session', strength: 'soft', tags: ['deploy', 'even'], entities: ['r166'] }],
    [5, { ...base, title: 'r166 project', scope: 'project', strength: 'advisory' }],
    [6, { ...base, title: 'r166 null strength', strength: null, tags: null, entities: null }],
  ];
  const res = mcpWriteRun(home, calls);
  const tool = res.msgs.find((m) => m.id === 2).result.tools.find((x) => x.name === 'loci_write');
  assert.ok(tool !== undefined, 'loci_write listed in write mode');
  assert.ok(tool.description.includes('scope must be workspace, project or global'), 'description states the scope rule');
  assert.ok(tool.description.includes('strength must be hard, soft or advisory'), 'description states the strength rule');
  assert.ok(tool.description.includes('tags and entities must be arrays'), 'description states the tags/entities array rule');
  assert.ok(tool.description.includes('an invalid value is a tool error and nothing is written'), 'description says invalid writes nothing');
  assert.deepEqual(tool.inputSchema.properties.scope.enum, ['workspace', 'project', 'global']);
  assert.deepEqual(tool.inputSchema.properties.strength.enum, ['hard', 'soft', 'advisory']);
  // Every refusal: exact sentence, isError true, nothing stored
  const checkGroup = (from, values, expected) => {
    for (let i = 0; i < values.length; i += 1) {
      const id = from + i;
      assert.equal(res.isError(id), true, `id ${id} value ${JSON.stringify(values[i])} must be isError true`);
      assert.equal(res.textOf(id), expected, `id ${id} value ${JSON.stringify(values[i])}`);
      assert.equal(res.textOf(id).includes('stored '), false, `refusal ${id} must not claim a stored id`);
    }
  };
  checkGroup(100, badScope, M_SCOPE);
  checkGroup(110, badStrength, M_STRENGTH);
  checkGroup(120, badTags, M_TAGS);
  checkGroup(130, badEntities, M_ENTITIES);
  // Valid writes succeed and return stored ids
  const storedIds = {};
  for (const id of [3, 4, 5, 6]) {
    assert.equal(res.isError(id), false, `valid write ${id}: ${res.textOf(id).slice(0, 120)}`);
    const m = /^stored (m_[A-Z0-9]+) as boundary/.exec(res.textOf(id));
    assert.ok(m, `valid write ${id} returns a stored boundary id: ${res.textOf(id)}`);
    storedIds[id] = m[1];
  }
  assert.equal(new Set(Object.values(storedIds)).size, 4, 'four distinct entries stored');
  // Reopen the store: only the four valid writes exist, with the requested fields
  const again = openAgain(home);
  try {
    const sc = resolveScopes({ sessionId: 'r166-reader', cwd: home });
    const entries = [3, 4, 5, 6].map((id) => again.get(storedIds[id]).entry);
    const all = again.db.prepare("SELECT id, title, scope_key, strength, tags, entities FROM memory WHERE class='boundary' AND status='active' AND valid_to IS NULL ORDER BY ord ASC").all();
    assert.equal(all.length, 4, 'only the four valid writes were stored (all refused writes wrote nothing)');
    const byTitle = Object.fromEntries(all.map((row) => [row.title, row]));
    assert.equal(byTitle['r166 default'].strength, 'hard', 'absent strength defaults to hard');
    assert.equal(byTitle['r166 default'].scope_key, sc.workspace, 'absent scope defaults to workspace');
    assert.equal(byTitle['r166 session alias'].strength, 'soft', 'valid strength soft is stored');
    assert.equal(byTitle['r166 session alias'].scope_key, sc.workspace, 'legacy scope session still maps to workspace');
    const tagsJson = typeof byTitle['r166 session alias'].tags === 'string' ? JSON.parse(byTitle['r166 session alias'].tags) : byTitle['r166 session alias'].tags;
    assert.deepEqual(tagsJson, ['deploy', 'even'], 'valid tags array stored');
    const entJson = typeof byTitle['r166 session alias'].entities === 'string' ? JSON.parse(byTitle['r166 session alias'].entities) : byTitle['r166 session alias'].entities;
    assert.equal(entJson.length, 1, 'valid entities array stored');
    assert.equal(entJson[0].name, 'r166', 'the entity name survives the store normalization');
    assert.equal(byTitle['r166 project'].strength, 'advisory', 'valid strength advisory is stored');
    assert.equal(byTitle['r166 project'].scope_key, sc.project, 'scope project stored in the project scope key');
    assert.equal(byTitle['r166 null strength'].strength, 'hard', 'null strength defaults to hard');
    assert.equal(entries.length, 4);
  } finally {
    again.close();
  }
  // A read-only server still refuses loci_write with the historical sentence before any argument validation
  const ro = mcpWriteRun(home, [[7, { ...base, scope: 'workspce' }]], false);
  assert.equal(ro.isError(7), true);
  assert.equal(ro.textOf(7), 'this server is read-only; start it with --allow-write to propose memories');
  const toolList = ro.msgs.find((m) => m.id === 2).result.tools.map((x) => x.name);
  assert.equal(toolList.includes('loci_write'), false, 'read-only mode still hides loci_write from tools/list');
});

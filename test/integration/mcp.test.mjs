import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { ensureMemoryRoot, layout } from '../../src/host/paths.js';
import { resolveScopes } from '../../src/host/scope.js';
import { Store } from '../../src/host/store/store.js';
import { readFileSync } from 'node:fs';

const SERVER = fileURLToPath(new URL('../../src/mcp/server.js', import.meta.url));

/** Send one JSON-RPC line and collect the first response. */
function withServer(home, lines, options = {}) {
  const { timeoutMs = 15_000, args = [] } = options;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SERVER, '--home', home, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, DSH_HOME: home },
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`mcp timeout; stderr: ${err.slice(0, 500)}`));
    }, timeoutMs);
    child.stdout.on('data', (chunk) => {
      out += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      err += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', () => {
      clearTimeout(timer);
      const messages = out
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return undefined;
          }
        })
        .filter(Boolean);
      resolve({ messages, err });
    });
    for (const line of lines) child.stdin.write(`${JSON.stringify(line)}\n`);
    child.stdin.end();
  });
}

test('the MCP facade answers initialize and lists read-only tools', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot: root, paths: layout(root), config: effectiveConfig({}), pluginVersion: '1.0.0' });
  const scopes = resolveScopes({ sessionId: 'mcp-test', cwd: home });
  store.write({
    scope: 'workspace',
    scopeKey: scopes.workspace,
    scopeLabel: scopes.labels.workspace,
    class: 'procedure',
    status: 'active',
    trustSource: 'user',
    title: '发布顺序',
    body: 'staging → canary 10% → 全量，任一步失败立即停止。',
  });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(
    home,
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/list' },
      { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'loci_search', arguments: { query: '发布顺序' } } },
    ],
    // The facade reads the scope of the directory it is pointed at, so the test
    // has to name it. That is the point: an MCP client cannot see memory that
    // belongs to a project it was not started for.
    { args: ['--cwd', home] },
  );

  const init = messages.find((message) => message.id === 1);
  assert.equal(init.result.protocolVersion, '2024-11-05');
  assert.equal(init.result.serverInfo.name, 'loci');

  const list = messages.find((message) => message.id === 2);
  const names = list.result.tools.map((tool) => tool.name).sort();
  assert.deepEqual(names, ['loci_get', 'loci_search', 'loci_stats'], 'read-only by default: no write tool');
  for (const tool of list.result.tools) assert.ok(tool.description.length > 20);

  const call = messages.find((message) => message.id === 3);
  assert.equal(call.result.isError, false);
  assert.match(call.result.content[0].text, /canary|发布顺序/);
});

test('the facade does not read another workspace\'s memory', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-scope-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot: root, paths: layout(root), config: effectiveConfig({}), pluginVersion: '1.1.0' });
  // Seeded for one directory, read from another.
  const other = resolveScopes({ sessionId: 'a', cwd: join(home, 'project-a') });
  store.write({
    scope: 'workspace',
    scopeKey: other.workspace,
    scopeLabel: other.labels.workspace,
    class: 'episode',
    status: 'active',
    trustSource: 'user',
    title: '项目 A 的私有约定',
    body: '只属于项目 A。',
  });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(
    home,
    [
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '0' } } },
      { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'loci_search', arguments: { query: '私有约定' } } },
    ],
    { args: ['--cwd', join(home, 'project-b')] },
  );
  const call = messages.find((message) => message.id === 2);
  assert.equal(call.result.isError, false);
  const text = call.result.content[0].text;
  assert.match(text, /total=0/, 'project B must not see project A');
  assert.equal(text.includes('私有约定'), false, 'the title must not leak across workspaces');
});

/**
 * Round 52 — the optional MCP facade and the `/loci search` command still printed `hit.kind`, a column schema v20
 * dropped: every result line read `m_… · undefined · title`. Its write mode sent the retired `kind` to store.write,
 * which ignored it and stored every proposal as an episode, and it hand-wrote a provenance path with a doubled
 * `workspace:` segment and no node chain. These tests pin the repaired behaviour.
 */
const rpc = (id, name, args) => ({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
const hello = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'probe', version: '1' } } };
const textOf = (messages, id) => messages.find((message) => message.id === id)?.result?.content?.[0]?.text ?? '';

test('the MCP facade renders class and the fields each class carries, never the retired kind', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-render-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot: root, paths: layout(root), config: effectiveConfig({}), pluginVersion: '8.6.10' });
  const scopes = resolveScopes({ sessionId: 'mcp-render', cwd: home });
  const written = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'procedure', status: 'active', trustSource: 'user',
    title: '发布顺序', body: 'staging → canary 10% → 全量。', goal: '零停机发布', steps: ['先发 staging', '再放量 10%'], outcomeKey: '全量健康',
    verifyCmd: 'node --version', whenCondition: '工作日发布', evidence: { quote: '发布记录 #12' },
  });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { messages } = await withServer(home, [hello, rpc(2, 'loci_search', { query: '发布顺序' }), rpc(3, 'loci_get', { id: written.entry.id })], { args: ['--cwd', home] });
  const search = textOf(messages, 2);
  assert.match(search, new RegExp(`${written.entry.id} · procedure · 发布顺序`), 'search shows the hit class where it used to print undefined');
  assert.equal(search.includes('undefined'), false);
  const get = textOf(messages, 3);
  assert.match(get, new RegExp(`${written.entry.id}@1 · procedure · active`));
  assert.equal(get.includes('undefined'), false);
  assert.match(get, /goal: 零停机发布/);
  assert.match(get, /when: 工作日发布/);
  assert.match(get, /steps:\n {2}1\. 先发 staging\n {2}2\. 再放量 10%/);
  assert.match(get, /outcomeKey: 全量健康/);
  assert.match(get, /verifyCmd: node --version/);
  assert.match(get, /evidence: “发布记录 #12”/);
});

test('MCP loci_write stores the requested class with its fields, evidence and a real provenance chain', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-write-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const store = new Store({ memoryRoot: root, paths: layout(root), config: effectiveConfig({}), pluginVersion: '8.6.10' });
  const scopes = resolveScopes({ sessionId: 'mcp-write', cwd: home });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const version = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')).version;
  const { messages } = await withServer(
    home,
    [
      hello,
      rpc(2, 'loci_write', {
        class: 'procedure', title: '发布顺序', body: 'staging → canary 10% → 全量。', evidence: '发布记录 #12',
        goal: '零停机发布', when: '工作日发布', steps: ['先发 staging', '再放量 10%'], outcomeKey: '全量健康', verifyCmd: 'node --version',
      }),
      rpc(3, 'loci_write', { class: 'boundary', title: '迁移前必须备份', body: '任何迁移前先做一次可恢复的备份。', constraint: '迁移前必须先确认备份可恢复', strength: 'soft', evidence: '2026-12 误删演练' }),
      rpc(4, 'loci_write', { class: 'episode', title: '缓存排查', body: '缓存键缺少版本导致旧数据。', situation: '发布后页面显示旧数据', attempt: '对比缓存键', outcome: '加上版本号后恢复', next: '缓存键带版本', evidence: 'tool call 7' }),
      rpc(5, 'loci_write', { kind: 'procedural', title: '旧客户端流程', body: '旧 kind 仍应映射到 procedure。', evidence: '旧客户端日志', goal: '兼容旧调用', steps: ['一', '二'], outcomeKey: '流程完成', verifyCmd: 'echo ok' }),
      rpc(6, 'loci_stats', {}),
    ],
    { args: ['--cwd', home, '--allow-write'] },
  );
  assert.equal(messages.find((m) => m.id === 1).result.serverInfo.version, version, 'serverInfo reports the package version, not a frozen 1.0.0');
  const ids = new Map();
  for (const [id, cls] of [[2, 'procedure'], [3, 'boundary'], [4, 'episode'], [5, 'procedure']]) {
    const text = textOf(messages, id);
    const m = text.match(/^stored (m_[A-Z0-9]+) as (\w+) · active \(via external-mcp\)/);
    assert.ok(m, `write ${id} must confirm the stored class: ${text}`);
    assert.equal(m[2], cls, `write ${id} must land in the requested class`);
    ids.set(id, m[1]);
  }
  assert.match(textOf(messages, 6), /entries: 4 · revisions: 4/);

  const reader = new Store({ memoryRoot: root, paths: layout(root), config: effectiveConfig({}), pluginVersion: '8.6.10', readOnly: true });
  try {
    const p = reader.get(ids.get(2)).entry;
    assert.equal(p.class, 'procedure');
    assert.equal(p.goal, '零停机发布');
    assert.deepEqual(p.steps, ['先发 staging', '再放量 10%']);
    assert.equal(p.outcomeKey, '全量健康');
    assert.equal(p.verifyCmd, 'node --version');
    assert.equal(p.whenCondition, '工作日发布');
    assert.equal(p.evidence.quote, '发布记录 #12');
    assert.equal(p.scope, 'workspace');
    assert.equal(p.scopeKey, scopes.workspace);
    assert.equal(p.flags.includes('imported'), true);
    assert.equal(p.nodeId, 'client:probe@1');
    assert.match(p.path, /^user:[^/]+\/device:[^/]+\/agent:dsh@unknown\/workspace:[^/:]+\/client:probe@1\/$/, 'path has one workspace segment and a client leaf');
    assert.equal(p.path.includes('workspace:workspace:'), false);
    const clientNode = reader.db.prepare('SELECT id, kind, label FROM node WHERE id = ?').get('client:probe@1');
    assert.ok(clientNode, 'the provenance chain is upserted into the node table');
    assert.equal(clientNode.label, 'probe 1 via MCP');
    assert.ok(reader.db.prepare('SELECT COUNT(*) AS n FROM node WHERE id = ?').get(`workspace:${scopes.workspace.replace(/^workspace:/, '')}`).n >= 1);
    assert.equal(p.lineage.derivesFrom.kind, 'mcp');
    assert.equal(p.lineage.derivesFrom.clientLabel, 'probe 1 via MCP');

    const b = reader.get(ids.get(3)).entry;
    assert.equal(b.class, 'boundary');
    assert.equal(b.whenCondition, '迁移前必须先确认备份可恢复');
    assert.equal(b.strength, 'soft');
    assert.equal(b.evidence.quote, '2026-12 误删演练');
    const e = reader.get(ids.get(4)).entry;
    assert.equal(e.class, 'episode');
    assert.equal(e.whenCondition, '发布后页面显示旧数据');
    assert.equal(e.attempt, '对比缓存键');
    assert.equal(e.outcome, '加上版本号后恢复');
    assert.equal(e.next, '缓存键带版本');
    const legacy = reader.get(ids.get(5)).entry;
    assert.equal(legacy.class, 'procedure', 'legacy kind procedural maps onto procedure instead of silently becoming an episode');
    assert.equal(legacy.goal, '兼容旧调用');
    const tree = reader.provenanceTree({});
    assert.ok(tree.nodes.some((n) => n.id === 'client:probe@1' && n.total === 4), 'all four writes hang under the MCP client node');
  } finally {
    reader.close();
  }
});

test('MCP loci_write refuses incomplete or unknown shapes and writes nothing', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-refuse-'));
  ensureMemoryRoot(join(home, 'memory', 'loci'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const { messages } = await withServer(
    home,
    [
      hello,
      rpc(2, 'loci_write', { class: 'episode', title: '无证据的提议', body: '字段齐全但没有证据。', situation: 's', attempt: 'a', outcome: 'o', next: 'n' }),
      rpc(3, 'loci_write', { kind: 'semantic', title: '旧 kind 无害值', body: '缺 episode 字段与证据。', evidence: 'e' }),
      rpc(4, 'loci_write', { class: 'boundary', title: '缺约束', body: '正文。', evidence: 'e' }),
      rpc(5, 'loci_write', { class: 'procedure', title: '缺步骤', body: '正文。', evidence: 'e', goal: 'g', outcomeKey: 'o', verifyCmd: 'v' }),
      rpc(6, 'loci_write', { class: 'rule', title: '未知类别', body: '正文。', evidence: 'e' }),
      rpc(7, 'loci_stats', {}),
    ],
    { args: ['--cwd', home, '--allow-write'] },
  );
  const expected = {
    2: /evidence is required/,
    3: /an episode needs situation/,
    4: /a boundary needs constraint/,
    5: /a procedure needs steps/,
    6: /class must be episode, boundary or procedure/,
  };
  for (const [id, pattern] of Object.entries(expected)) {
    const message = messages.find((m) => m.id === Number(id));
    assert.equal(message.result.isError, true, `call ${id} must be refused`);
    assert.match(message.result.content[0].text, pattern);
  }
  assert.match(messages.find((m) => m.id === 7).result.content[0].text, /entries: 0 · revisions: 0 · withheld: 0/, 'refused proposals leave the store untouched');
});

/**
 * Round 57 — the MCP facade's `loci_get` rendered the entry but not where it came from, although the host tools'
 * `loci_get` and `loci_recall` have printed a `from:` line since 8.6.6/8.6.7. An external agent judging applicability got
 * less than the host model did. Both doors now go through `renderOrigin` in `src/host/provenance.js`.
 */
test('MCP loci_get prints the same from: origin line as the host tools, and omits it for entries without provenance', async (t) => {
  const { resolveChain } = await import('../../src/host/provenance.js');
  const { createTools } = await import('../../src/host/tools/tools.js');
  const { DEFAULTS } = await import('../../src/host/config.js');
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-origin-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.15' });
  const scopes = resolveScopes({ sessionId: 'mcp-origin-session', cwd: home });
  const chain = resolveChain({
    sessionId: 'mcp-origin-session',
    sessionTitle: 'MCP 出处会话',
    workspaceKey: scopes.workspace,
    workspaceLabel: scopes.labels.workspace,
  });
  const written = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool',
    title: '有出处的边界 MCP', body: '正文。', whenCondition: '必须保留出处 MCP', evidence: { quote: '观察' },
    path: chain.path, nodeId: chain.nodeId, provenance: chain.chain,
  });
  const legacy = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'episode', trustSource: 'user',
    title: '没有出处的旧记忆 MCP', body: '正文。',
  });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(
    home,
    [hello, rpc(2, 'loci_get', { id: written.entry.id }), rpc(3, 'loci_get', { id: legacy.entry.id })],
    { args: ['--cwd', home] },
  );
  const mcpText = textOf(messages, 2);
  const mcpFrom = mcpText.split('\n').find((line) => line.startsWith('from: '));
  assert.ok(mcpFrom !== undefined, 'MCP loci_get renders a from: line for an entry with provenance');
  const workspaceId = chain.path.split('/').find((part) => part.startsWith('workspace:'));
  assert.ok(mcpFrom.includes(`session「MCP 出处会话」 [${chain.nodeId}]`), 'session label and bracketed node id are printed: ' + mcpFrom);
  assert.ok(mcpFrom.includes(`workspace「${scopes.labels.workspace}」 [${workspaceId}]`), 'workspace label and bracketed node id are printed: ' + mcpFrom);
  assert.ok(mcpFrom.indexOf(`[${chain.nodeId}]`) < mcpFrom.indexOf(`[${workspaceId}]`), 'leaf first');
  // The from: line sits in the metadata above the body, and the body/class fields still follow.
  assert.ok(mcpText.indexOf('from: ') < mcpText.indexOf('正文。'), 'origin is metadata, not part of the body');
  assert.ok(mcpText.includes('constraint: 必须保留出处 MCP'));
  assert.equal(mcpText.includes('undefined'), false);
  assert.doesNotMatch(textOf(messages, 3), /^from: /m, 'no origin line for an entry that has no provenance path');

  // Parity: the host tool prints the identical line for the same entry.
  const reopened = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.15' });
  const defs = new Map(createTools({ store: reopened, config: (key) => DEFAULTS[key], log: undefined }).map((definition) => [definition.name, definition]));
  const got = await defs.get('loci_get').execute({ id: written.entry.id }, {
    agent: { session: { id: 'reader-session', header: { cwd: home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  });
  const hostText = defs.get('loci_get').output.render({}, got)[0].text;
  const hostFrom = hostText.split('\n').find((line) => line.startsWith('from: '));
  reopened.close();
  assert.equal(mcpFrom, hostFrom, 'MCP loci_get and host loci_get print the identical from: line');
});

/**
 * Round 60 — the MCP `loci_get` learns `asOf` in the same step as the host tool: the revision that was current at an
 * ISO 8601 instant, worded like the host ("superseded later", "as of <ISO>"), a clear answer when nothing was current
 * then, and a refusal for an unparseable instant or for both revision and asOf at once.
 */
test('MCP loci_get asOf answers with the revision that was current then, matching the host wording', async (t) => {
  const T0 = Date.UTC(2026, 9, 20, 8, 0, 0); // 2026-10-20T08:00:00Z
  const T1 = T0 + 3_600_000;
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-asof-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const clock = { now: T0 };
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), now: () => clock.now, pluginVersion: '8.6.17' });
  const scopes = resolveScopes({ sessionId: 'mcp-asof-session', cwd: home });
  const written = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'episode', trustSource: 'tool',
    title: '十月的发布窗口', body: '十月的发布窗口是周二，第一版。', evidence: { quote: '观察-ASOF' },
  });
  clock.now = T1;
  store.update(written.entry.id, { title: '十一月的发布窗口', body: '发布窗口改到周三，第二版。', evidence: '观察-ASOF-2' });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const id = written.entry.id;
  const { messages } = await withServer(
    home,
    [
      hello,
      rpc(2, 'loci_get', { id, asOf: new Date(T0 + 60_000).toISOString() }),
      rpc(3, 'loci_get', { id, asOf: new Date(T0 - 60_000).toISOString() }),
      rpc(4, 'loci_get', { id, asOf: 'not-a-date' }),
      rpc(5, 'loci_get', { id, revision: 1, asOf: new Date(T0 + 60_000).toISOString() }),
      rpc(6, 'loci_get', { id, asOf: '2026-02-30' }),
      rpc(7, 'loci_get', { id, revision: '1', asOf: new Date(T0 + 60_000).toISOString() }),
      rpc(8, 'loci_get', { id, revision: 1.5 }),
      rpc(9, 'loci_get', { id, asOf: '2026-10-20T08:01:00' }),
    ],
    { args: ['--cwd', home] },
  );
  const past = textOf(messages, 2);
  assert.equal(messages.find((message) => message.id === 2)?.result?.isError, false);
  assert.match(past, new RegExp(`^${id}@1 · episode · superseded later · as of ${new Date(T0 + 60_000).toISOString()}`, 'm'));
  assert.ok(past.includes('十月的发布窗口') && past.includes('第一版'), 'the first wording is shown');
  assert.ok(!past.includes('十一月的发布窗口') && !past.includes('第二版'), 'the later wording did not exist yet');
  assert.ok(past.includes('history: 2 revisions'));

  const miss = messages.find((message) => message.id === 3)?.result;
  assert.equal(miss?.isError, false, 'nothing was current then is an answer, not an error');
  assert.match(textOf(messages, 3), /^No revision of .* was current at 2026-10-20T07:59:00\.000Z/);

  const bad = messages.find((message) => message.id === 4)?.result;
  assert.equal(bad?.isError, true);
  assert.match(textOf(messages, 4), /asOf must be an ISO 8601 date or timestamp, got "not-a-date"/);
  const both = messages.find((message) => message.id === 5)?.result;
  assert.equal(both?.isError, true);
  assert.match(textOf(messages, 5), /pass either revision or asOf, not both/);
  // Same strict clock and revision rules as the host tool (asof.js): an impossible date does not roll over, a string
  // or fractional revision is refused instead of being ignored, and an offset-less timestamp means UTC.
  const rollover = messages.find((message) => message.id === 6)?.result;
  assert.equal(rollover?.isError, true, '2026-02-30 must be refused, not rolled over');
  assert.match(textOf(messages, 6), /asOf must be an ISO 8601 date or timestamp, got "2026-02-30"/);
  const bothWithStringRevision = messages.find((message) => message.id === 7)?.result;
  assert.equal(bothWithStringRevision?.isError, true, 'a string revision plus asOf is still naming two revisions');
  assert.match(textOf(messages, 7), /pass either revision or asOf, not both/);
  const badRevision = messages.find((message) => message.id === 8)?.result;
  assert.equal(badRevision?.isError, true, 'a fractional revision is refused rather than silently ignored');
  assert.match(textOf(messages, 8), /revision must be an integer/);
  const offsetless = textOf(messages, 9);
  assert.equal(messages.find((message) => message.id === 9)?.result?.isError, false);
  assert.match(offsetless, new RegExp(`^${id}@1 · episode · superseded later · as of ${new Date(T0 + 60_000).toISOString()}`, 'm'), 'an offset-less timestamp is read as UTC');

  // Parity: the host tool prints the same header for the same as-of read.
  const reopened = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.17' });
  const { createTools } = await import('../../src/host/tools/tools.js');
  const { DEFAULTS } = await import('../../src/host/config.js');
  const defs = new Map(createTools({ store: reopened, config: (key) => DEFAULTS[key], log: undefined }).map((definition) => [definition.name, definition]));
  const got = await defs.get('loci_get').execute({ id, asOf: new Date(T0 + 60_000).toISOString() }, {
    agent: { session: { id: 'reader-session', header: { cwd: home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  });
  const hostText = defs.get('loci_get').output.render({}, got)[0].text;
  reopened.close();
  // The host header also carries ` · workspace:<label>` (MCP has no scope label on its header); everything else,
  // including the "superseded later" wording and the `as of <ISO>` stamp, is identical.
  const hostWithoutScope = hostText.split('\n')[0].replace(/ · [a-z]+:[^·]+(?= · as of |$)/, '');
  assert.equal(past.split('\n')[0], hostWithoutScope, 'MCP and host print the identical as-of header wording');
});

/**
 * Round 61 — MCP `loci_search` hits carry the same `from:` origin line as MCP `loci_get` and the host's recall.
 * Before this an external agent saw where a memory came from only after opening it by id; hits that predate the
 * provenance tree print no origin line at all.
 */
test('MCP loci_search prints a from: origin line under each hit that has provenance, identical to host recall, and none for legacy rows', async (t) => {
  const { resolveChain } = await import('../../src/host/provenance.js');
  const { createTools } = await import('../../src/host/tools/tools.js');
  const { DEFAULTS } = await import('../../src/host/config.js');
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-search-origin-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.18' });
  const scopes = resolveScopes({ sessionId: 'mcp-search-origin-session', cwd: home });
  const chain = resolveChain({
    sessionId: 'mcp-search-origin-session',
    sessionTitle: 'MCP 搜索出处会话',
    workspaceKey: scopes.workspace,
    workspaceLabel: scopes.labels.workspace,
  });
  const written = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool',
    title: '有出处的边界 mcpsearchorigin', body: '正文，带出处的搜索命中。', whenCondition: '搜索命中必须带出处 mcpsearchorigin', evidence: { quote: '观察-搜索' },
    path: chain.path, nodeId: chain.nodeId, provenance: chain.chain,
  });
  const legacy = store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'episode', trustSource: 'user',
    title: '没有出处的旧记忆 mcpsearchorigin', body: '旧正文，没有出处。',
  });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(home, [hello, rpc(2, 'loci_search', { query: 'mcpsearchorigin' })], { args: ['--cwd', home] });
  const text = textOf(messages, 2);
  assert.equal(messages.find((message) => message.id === 2)?.result?.isError, false);
  const lines = text.split('\n');
  assert.ok(lines[0].startsWith('total=2 returned=2'), 'both entries matched: ' + lines[0]);
  const hitIndex = (id) => lines.findIndex((line) => line.startsWith(`${id} · `));
  const goodAt = hitIndex(written.entry.id);
  const legacyAt = hitIndex(legacy.entry.id);
  assert.ok(goodAt >= 0 && legacyAt >= 0, 'both hit lines are present');
  const goodOrigin = lines[goodAt + 1];
  assert.ok(goodOrigin.startsWith('  from: '), 'the hit with provenance is followed by an indented from: line: ' + goodOrigin);
  const workspaceId = chain.path.split('/').find((part) => part.startsWith('workspace:'));
  assert.ok(goodOrigin.includes(`session「MCP 搜索出处会话」 [${chain.nodeId}]`), 'session label and bracketed node id are printed: ' + goodOrigin);
  assert.ok(goodOrigin.includes(`workspace「${scopes.labels.workspace}」 [${workspaceId}]`), 'workspace label and bracketed node id are printed: ' + goodOrigin);
  assert.ok(goodOrigin.indexOf(`[${chain.nodeId}]`) < goodOrigin.indexOf(`[${workspaceId}]`), 'leaf first');
  assert.ok(lines[goodAt + 2].startsWith('  正文'), 'the snippet still follows the origin');
  // The legacy hit has no origin line between its title and its snippet.
  assert.ok(!lines[legacyAt + 1].includes('from: '), 'a hit without provenance prints no origin line: ' + lines[legacyAt + 1]);
  assert.ok(lines[legacyAt + 1].startsWith('  旧正文'), 'the legacy hit goes straight to its snippet');
  assert.equal(text.includes('undefined'), false);

  // Parity: the host recall prints the identical origin string for the same entry.
  const reopened = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.18' });
  const defs = new Map(createTools({ store: reopened, config: (key) => DEFAULTS[key], log: undefined }).map((definition) => [definition.name, definition]));
  const recalled = await defs.get('loci_recall').execute({ query: 'mcpsearchorigin' }, {
    agent: { session: { id: 'reader-session', header: { cwd: home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  });
  const hostText = defs.get('loci_recall').output.render({}, recalled)[0].text;
  reopened.close();
  const hostFrom = hostText.split('\n').map((line) => line.trim()).find((line) => line.startsWith('from: '));
  assert.equal(goodOrigin.trim(), hostFrom, 'MCP loci_search and host loci_recall print the identical from: line');
});

/**
 * Round 66 — the procedure tree reaches the model-facing doors. Opening one procedure with `loci_get` (host tool and
 * MCP facade) also lists the live branches under the same normalized goal and marks the ones sharing this branch's
 * outcome as interchangeable; a historical read (revision / asOf) stays in its own instant and carries no live tree.
 */
test('MCP loci_get shows the procedure goal branches and interchangeable outcomes, identical to the host tool', async (t) => {
  const { createTools } = await import('../../src/host/tools/tools.js');
  const { DEFAULTS } = await import('../../src/host/config.js');
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-branches-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.24' });
  const scopes = resolveScopes({ sessionId: 'mcp-branches-session', cwd: home });
  const mk = (title, when, outcome) => store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'procedure', trustSource: 'tool',
    title, body: `body for ${title}`, goal: 'mcp deploy the service', whenCondition: when, outcomeKey: outcome,
    steps: ['one', 'two'], verifyCmd: 'node --check example.js', evidence: { quote: 'observed' }, status: 'active',
  }).entry;
  const a = mk('staging route', 'staging', 'service healthy');
  const b = mk('production route', 'production', 'Service Healthy');
  const c = mk('canary route', 'canary', 'canary metrics green');
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(
    home,
    [hello, rpc(2, 'loci_get', { id: a.id }), rpc(3, 'loci_get', { id: a.id, revision: 1 })],
    { args: ['--cwd', home] },
  );
  const mcpText = textOf(messages, 2);
  assert.ok(mcpText.includes('branches under this goal (in use): 3'), mcpText);
  assert.ok(mcpText.includes('- this: when: staging · outcome: service healthy · interchangeable with another live branch (same outcome)'), mcpText);
  const altLine = mcpText.split('\n').map((line) => line.trim()).find((line) => line.startsWith(`- ${b.id}:`));
  assert.ok(altLine !== undefined, 'the sibling branch id is printed');
  assert.equal(altLine, `- ${b.id}: when: production · outcome: Service Healthy · interchangeable with this (same outcome) · title: production route`);
  const otherLine = mcpText.split('\n').map((line) => line.trim()).find((line) => line.startsWith(`- ${c.id}:`));
  assert.equal(otherLine, `- ${c.id}: when: canary · outcome: canary metrics green · title: canary route`);
  assert.equal(textOf(messages, 3).includes('branches under this goal'), false, 'a historical read carries no present-day tree');

  // Parity with the host tool: the branch block is identical.
  const reopened = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.24' });
  const defs = new Map(createTools({ store: reopened, config: (key) => DEFAULTS[key], log: undefined }).map((definition) => [definition.name, definition]));
  const got = await defs.get('loci_get').execute({ id: a.id }, {
    agent: { session: { id: 'reader-branches', header: { cwd: home } } },
    signal: { aborted: false },
  });
  const hostText = defs.get('loci_get').output.render({}, got)[0].text;
  reopened.close();
  const tail = (text) => text.slice(text.indexOf('branches under this goal')).trimEnd();
  assert.equal(tail(mcpText), tail(hostText), 'MCP loci_get and host loci_get print the identical procedure-branch lines');

  // Archived alternatives drop out of the live view on both doors (a fresh server reads the updated database).
  const reopen = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.24' });
  reopen.archive(b.id, true, { actor: 'panel', reason: 'retired route' });
  reopen.archive(c.id, true, { actor: 'panel', reason: 'retired route' });
  reopen.close();
  const archivedRun = await withServer(
    home,
    [hello, rpc(2, 'loci_get', { id: a.id }), rpc(3, 'loci_get', { id: b.id })],
    { args: ['--cwd', home] },
  );
  assert.ok(textOf(archivedRun.messages, 2).includes('branches under this goal (in use): this is the only live branch'));
  const archivedText = textOf(archivedRun.messages, 3);
  assert.ok(archivedText.includes('other live branches under the same goal (in use): 1'), archivedText);
  assert.ok(archivedText.includes(`- ${a.id}: when: staging · outcome: service healthy · title: staging route`), archivedText);
  assert.ok(archivedText.includes('this procedure is not among the live branches now: archived, soft-deleted, closed or withheld'));
});

/**
 * Round 69 — MCP `loci_search` hits carry the same one-line procedure branch hint the host `loci_recall` prints
 * (8.6.26): a procedure with live siblings under the same normalized goal says how many there are and how many are
 * interchangeable alternatives. Solo procedures, boundaries and archived alternatives get none; the wording is shared.
 */
test('MCP loci_search prints the procedure branch hint under each hit with live siblings, identical to host recall', async (t) => {
  const { createTools } = await import('../../src/host/tools/tools.js');
  const { DEFAULTS } = await import('../../src/host/config.js');
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-search-branches-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.27' });
  const scopes = resolveScopes({ sessionId: 'mcp-search-branches-session', cwd: home });
  const mk = (title, when, outcome, goal = 'mcp search rollout goal') => store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'procedure', trustSource: 'tool',
    title, body: `branchhintmcp fixture body for ${title}`, goal, whenCondition: when, outcomeKey: outcome,
    steps: ['one', 'two'], verifyCmd: 'node --check example.js', evidence: { quote: 'observed' }, status: 'active',
  }).entry;
  const a = mk('search staging route', 'staging', 'service healthy');
  const b = mk('search production route', 'production', 'Service Healthy');
  const c = mk('search canary route', 'canary', 'canary metrics green');
  const d = mk('search solo route', 'monthly', 'maintenance done', 'mcp solo goal');
  store.write({
    scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace, class: 'boundary', trustSource: 'tool',
    title: 'search branchhintmcp boundary', body: 'branchhintmcp boundary body', whenCondition: 'branchhintmcp must stay a rule',
    strength: 'hard', evidence: { quote: 'observed' }, status: 'active',
  });
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(
    home,
    [hello, rpc(2, 'loci_search', { query: 'branchhintmcp', detail: 'snippet', limit: 10 })],
    { args: ['--cwd', home] },
  );
  const mcpText = textOf(messages, 2);
  const hintLines = (text) => text.split('\n').map((line) => line.trim()).filter((line) => line.startsWith('branches: '));
  const mcpHints = hintLines(mcpText);
  assert.equal(mcpHints.length, 3, mcpText);
  assert.ok(mcpText.includes(`  branches: 3 live under this goal · 1 interchangeable with this · loci_get ${a.id} lists them`), mcpText);
  assert.ok(mcpText.includes(`  branches: 3 live under this goal · 1 interchangeable with this · loci_get ${b.id} lists them`), mcpText);
  assert.ok(mcpText.includes(`  branches: 3 live under this goal · no interchangeable alternative · loci_get ${c.id} lists them`), mcpText);
  assert.equal(mcpText.includes(`loci_get ${d.id} lists them`), false, 'a solo procedure under its own goal gets no hint');
  assert.ok(mcpText.includes('search branchhintmcp boundary'), 'the boundary hit is returned but carries no branch hint line');

  // Parity with the host recall hint wording for the same entries.
  const reopened = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.27' });
  const defs = new Map(createTools({ store: reopened, config: (key) => DEFAULTS[key], log: undefined }).map((definition) => [definition.name, definition]));
  const recalled = await defs.get('loci_recall').execute({ query: 'branchhintmcp', detail: 'snippet', limit: 10 }, {
    agent: { session: { id: 'reader-search-branches', header: { cwd: home } } },
    signal: { aborted: false },
  });
  const hostText = defs.get('loci_recall').output.render({}, recalled)[0].text;
  const hostHints = hintLines(hostText);
  assert.equal(hostHints.length, 3);
  for (const hint of mcpHints) assert.ok(hostHints.includes(hint), `host recall prints the identical hint: ${hint}`);

  // Archiving both alternatives: MCP search shows no hint lines while still returning the remaining staging route.
  reopened.archive(b.id, true, { actor: 'panel', reason: 'retired route' });
  reopened.archive(c.id, true, { actor: 'panel', reason: 'retired route' });
  reopened.close();
  const archivedRun = await withServer(
    home,
    [hello, rpc(2, 'loci_search', { query: 'branchhintmcp', detail: 'snippet', limit: 10 })],
    { args: ['--cwd', home] },
  );
  const archivedText = textOf(archivedRun.messages, 2);
  assert.equal(hintLines(archivedText).length, 0, archivedText);
  assert.ok(archivedText.includes(a.id), 'the remaining staging route is still returned');
  assert.equal(archivedText.includes(b.id), false, 'the archived production route is outside MCP search results');
});

/**
 * Round 75 — a scoped MCP loci_search counts live branches over the caller's readable scopes, the same set MCP
 * loci_get lists, so its hint agrees with the loci_get it points to (independent review reviewer-r75, finding 2).
 */
test('MCP loci_search with a scope still counts every readable live branch, matching MCP loci_get', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'loci-mcp-search-scoped-'));
  const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
  const paths = layout(root);
  const store = new Store({ memoryRoot: root, paths, config: effectiveConfig({ home }), pluginVersion: '8.6.32' });
  const scopes = resolveScopes({ sessionId: 'scoped-session-75', cwd: home });
  const write = (title, scope) => store.write({
    scope, scopeKey: scopes[scope], scopeLabel: scopes.labels[scope], class: 'procedure', trustSource: 'tool',
    title, body: `scopemcp75 fixture body for ${title}`, goal: 'mcp scoped branch goal', whenCondition: `when ${title}`,
    outcomeKey: `outcome ${title}`, steps: ['one'], verifyCmd: 'node --check example.js', evidence: { quote: 'observed' }, status: 'active',
  }).entry;
  const a = write('scopemcp75 workspace first', 'workspace');
  const b = write('scopemcp75 workspace second', 'workspace');
  // The third live branch lives in the MCP server's own session scope: readable by loci_get, outside a
  // `scope: "workspace"` search result (workspace + global only).
  const c = write('scopemcp75 session third', 'session');
  store.close();
  t.after(() => rmSync(home, { recursive: true, force: true }));

  const { messages } = await withServer(
    home,
    [hello, rpc(2, 'loci_search', { query: 'scopemcp75', scope: 'workspace', detail: 'snippet', limit: 10 }), rpc(3, 'loci_get', { id: a.id })],
    { args: ['--cwd', home, '--session', 'scoped-session-75'] },
  );
  const searchText = textOf(messages, 2);
  assert.ok(searchText.includes(a.id) && searchText.includes(b.id), searchText);
  assert.equal(searchText.includes(c.id), false, 'the session procedure is outside the workspace-scoped search');
  assert.ok(searchText.includes(`  branches: 3 live under this goal · no interchangeable alternative · loci_get ${a.id} lists them`), searchText);
  assert.ok(searchText.includes(`  branches: 3 live under this goal · no interchangeable alternative · loci_get ${b.id} lists them`), searchText);
  const getText = textOf(messages, 3);
  assert.ok(getText.includes('branches under this goal (in use): 3'), getText);
});

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { importPeer } from '../../src/host/store/importers.js';
import { LEAF_KINDS, resolveChain } from '../../src/host/provenance.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Every memory has an author, and it is not always a conversation.
 *
 * The operator's question is the one this answers: "where did this come from, who put it here, should I believe it?" A
 * store that writes to itself and cannot name the writer is a store whose entries all look equally trustworthy, which is
 * to say none of them do.
 *
 * Three leaf kinds, because there are three ways memory arrives:
 *   session  — a DSH conversation, recorded by the model inside it
 *   client   — another AI over MCP, which has no session and no preset
 *   cli      — a person at a command line, importing or writing directly
 */

test('a session origin names the conversation', () => {
  const chain = resolveChain({
    origin: { kind: 'session', key: 'session-abc', label: '排查端口' },
    workspaceKey: 'w',
    agentVersion: '0.2.2-rc.3',
    env: { DSH_LOCI_DEVICE_ID: 'd' },
  });
  assert.equal(chain.chain[4].kind, 'session');
  assert.equal(chain.chain[4].id, 'session:session-abc');
  assert.equal(chain.chain[4].label, '排查端口');
  assert.ok(chain.path.endsWith('session:session-abc/'));
});

test('an MCP client origin names the client and its version', () => {
  const chain = resolveChain({
    origin: { kind: 'client', key: 'claude-desktop@0.7.1', label: 'Claude Desktop 0.7.1 via MCP' },
    workspaceKey: 'w',
    agentVersion: '0.2.2-rc.3',
    env: { DSH_LOCI_DEVICE_ID: 'd' },
  });
  // Not `session:unknown`. An external client is a different kind of author, and the path says which.
  assert.equal(chain.chain[4].kind, 'client');
  assert.equal(chain.chain[4].id, 'client:claude-desktop@0.7.1');
  assert.ok(chain.path.includes('/client:claude-desktop@0.7.1/'));
  assert.ok(!chain.path.includes('unknown'));
});

test('a CLI origin names the account that ran the command', () => {
  const chain = resolveChain({
    origin: { kind: 'cli', key: 'king_', label: 'import via CLI (auto-memory)' },
    workspaceKey: 'w',
    agentVersion: '0.2.2-rc.3',
    env: { DSH_LOCI_DEVICE_ID: 'd' },
  });
  assert.equal(chain.chain[4].kind, 'cli');
  assert.equal(chain.chain[4].id, 'cli:king_');
});

test('an unknown origin kind falls back to a session rather than inventing one', () => {
  const chain = resolveChain({
    origin: { kind: 'nonsense', key: 'x' },
    workspaceKey: 'w',
    env: { DSH_LOCI_DEVICE_ID: 'd' },
  });
  // The fallback is the kind we can always justify, not a new kind that the schema would reject.
  assert.equal(chain.chain[4].kind, 'session');
  assert.deepEqual([...LEAF_KINDS], ['session', 'client', 'cli']);
});

test('an imported memory carries the CLI author and a real path', (t) => {
  const playground = openTestStore(t);
  const dir = mkdtempSync(join(tmpdir(), 'loci-cli-origin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, '_user'), { recursive: true });
  writeFileSync(
    join(dir, '_user', 'one.md'),
    '---\nname: one\ntitle: 导入的一条\ntype: semantic\n---\n\n正文内容。\n',
    'utf8',
  );

  const result = importPeer(playground.store, { from: 'auto-memory', dir });
  assert.equal(result.imported, 1);

  const row = playground.store.db.prepare('SELECT id, path, node_id FROM memory LIMIT 1').get();
  assert.ok(typeof row.path === 'string' && row.path.startsWith('user:'), 'the import gets a real chain');
  assert.ok(row.path.includes('/cli:'), 'and the leaf names the command line, not a session it never had');

  const entry = playground.store.get(row.id).entry;
  assert.equal(entry.lineage.derivesFrom.source, 'auto-memory', 'the ancestor is still recorded separately');
});

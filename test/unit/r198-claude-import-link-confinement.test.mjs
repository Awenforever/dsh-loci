import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { importPeer, readClaudeMemory } from '../../src/host/store/importers.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 198 (8.6.147) — `import --from claude` confines MEMORY.md links to the directory given and reports per-link
 * problems instead of following a link outside the directory or dropping a dangling link without a word.
 *
 * Observed on the 8.6.146 source (probe-claude-import-confine-r198.mjs, throwaway --home + DSH_HOME, lines 11,
 * cleanup removed): a peer dir with MEMORY.md linking `../outside-secret.md`, `real-note.md`, `missing-note.md` and
 * `sub/../../outside-two.md` gave `import --from claude --dir <peer> --json` → exit 0,
 * {"from":"claude","read":3,"imported":3,"skipped":0,"errors":[]}; plain "imported 3 from claude · read 3". The two
 * links that climb out of <peer> were read and imported (after reindex, search SECRET-BODY-OUTSIDE --all returned
 * total 4 / hits with id m_… and search "OUTSIDE SECRET TITLE" total 4 — the outside file's title and body landed in
 * the store); the dangling link was dropped silently. Root cause: readClaudeMemory push() did `join(dir, file)` and
 * read whatever existed, with no assertInside and no report for a missing target; importPeer always returned
 * errors: [] of a literal.
 * Fix: importers.js readClaudeMemory push() confines every target with assertInside(dir, join(dir, file)) (the same
 * lexical + realpath guard the Loci import uses), reports refused links / missing links / unreadable files into an
 * optional options.errors array and keeps importing the rest; importPeer threads its own errors array through the
 * Claude reader and returns it on every path (dry run, zero entries, success); CLI import --from … prints
 * result.errors lines (first 10) like the Loci-format import already does.
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));

function peerTree(t) {
  const base = mkdtempSync(join(tmpdir(), 'loci-r198-'));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const peer = join(base, 'claude-mem');
  mkdirSync(join(peer, 'sub'), { recursive: true });
  writeFileSync(join(base, 'outside-secret.md'), '---\ntitle: OUTSIDE SECRET TITLE\n---\n\nSECRET-BODY-OUTSIDE-1\n', 'utf8');
  writeFileSync(join(base, 'outside-two.md'), '# SECOND OUTSIDE\n\nSECRET-BODY-OUTSIDE-2\n', 'utf8');
  writeFileSync(join(peer, 'real-note.md'), '# Real note\n\nbody of the in-directory note\n', 'utf8');
  writeFileSync(join(peer, 'sub', 'inside-note.md'), '# Inside note\n\nbody of the nested in-directory note\n', 'utf8');
  writeFileSync(join(peer, 'MEMORY.md'), [
    '- [Secret outside](../outside-secret.md) — a link that climbs out of the given dir',
    '- [Real note](real-note.md) — an ordinary in-dir note',
    '- [Missing note](missing-note.md) — a dangling link',
    '- [Second escape](sub/../../outside-two.md) — another climbing link',
    '- [Inside note](sub/inside-note.md) — a nested in-dir note',
    '',
  ].join('\n'), 'utf8');
  return { base, peer };
}

const EXPECTED_ERRORS = (peer) => [
  { file: '../outside-secret.md', error: `refusing path outside ${resolve(peer)}: ${resolve(join(peer, '../outside-secret.md'))}` },
  { file: 'missing-note.md', error: `linked file not found: ${join(resolve(peer), 'missing-note.md')}` },
  { file: 'sub/../../outside-two.md', error: `refusing path outside ${resolve(peer)}: ${resolve(join(peer, 'sub/../../outside-two.md'))}` },
];

test('importPeer: Claude MEMORY.md links that leave --dir are refused and reported, dangling links reported, in-dir notes still import', (t) => {
  const { peer } = peerTree(t);
  const { store } = openTestStore(t);
  const result = importPeer(store, { from: 'claude', dir: peer });
  assert.equal(result.from, 'claude');
  assert.equal(result.read, 2, 'only the two in-directory notes are read; the two climbing links are not');
  assert.equal(result.imported, 2);
  assert.equal(result.skipped, 0);
  assert.deepEqual(result.errors, EXPECTED_ERRORS(peer));
  // the outside documents' words never reached the store
  const rows = store.db.prepare('SELECT title, body FROM memory').all();
  const text = rows.map((r) => `${r.title}\n${r.body}`).join('\n');
  assert.ok(!text.includes('SECRET-BODY-OUTSIDE'), 'outside body must not be imported');
  assert.ok(!text.includes('OUTSIDE SECRET TITLE') && !text.includes('SECOND OUTSIDE'), 'outside titles must not be imported');
  assert.ok(text.includes('Real note') && text.includes('Inside note'), 'the in-directory notes did land');

  // dry run reports the same problems and imports nothing
  const before = store.db.prepare('SELECT COUNT(*) AS n FROM memory').get().n;
  const dry = importPeer(store, { from: 'claude', dir: peer, dryRun: true });
  assert.equal(dry.imported, 0);
  assert.equal(dry.read, 2);
  assert.equal(dry.skipped, 2);
  assert.deepEqual(dry.errors, EXPECTED_ERRORS(peer));
  assert.equal(store.db.prepare('SELECT COUNT(*) AS n FROM memory').get().n, before, 'dry run wrote nothing');

  // the reader without an errors collector still confines links and returns only the in-dir entries
  const bare = readClaudeMemory(peer, {});
  assert.equal(bare.length, 2);
  assert.ok(bare.every((e) => !String(e.title).includes('OUTSIDE') && !String(e.body).includes('SECRET-BODY-OUTSIDE')));

  // a directory whose every link is refused/missing: zero entries, yet the errors come back
  const badBase = mkdtempSync(join(tmpdir(), 'loci-r198-bad-'));
  t.after(() => rmSync(badBase, { recursive: true, force: true }));
  const allBad = join(badBase, 'bad');
  mkdirSync(allBad, { recursive: true });
  writeFileSync(join(allBad, 'MEMORY.md'), '- [Gone](../outside-secret.md)\n- [Missing](gone.md)\n', 'utf8');
  const zero = importPeer(store, { from: 'claude', dir: allBad });
  assert.equal(zero.read, 0);
  assert.equal(zero.imported, 0);
  assert.equal(zero.skipped, 0);
  assert.equal(zero.errors.length, 2);
  assert.equal(zero.errors[0].file, '../outside-secret.md');
  assert.match(zero.errors[0].error, /^refusing path outside /);
  assert.equal(zero.errors[1].file, 'gone.md');
  assert.match(zero.errors[1].error, /^linked file not found: /);
});

test('CLI: import --from claude prints the per-link problems on stderr, returns them in --json errors, exit stays 0, outside content is not searchable', (t) => {
  const { peer } = peerTree(t);
  const home = mkdtempSync(join(tmpdir(), 'loci-r198-home-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  // keep the peer dir outside the throwaway home's memory root but inside the same temp area: reuse peerTree's base
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', home], { encoding: 'utf8', env: { ...process.env, DSH_HOME: home }, timeout: 60_000 });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  const expectedErr = EXPECTED_ERRORS(peer).map((e) => `  ${e.file}: ${e.error}\n`).join('');
  const json = run('import', '--from', 'claude', '--dir', peer, '--json');
  assert.equal(json.status, 0, json.stderr);
  const parsed = JSON.parse(json.stdout);
  assert.deepEqual(parsed, { from: 'claude', read: 2, imported: 2, skipped: 0, errors: EXPECTED_ERRORS(peer) });
  assert.equal(json.stderr, expectedErr);
  const plain = run('import', '--from', 'claude', '--dir', peer);
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stdout, 'imported 2 from claude · read 2\n');
  assert.equal(plain.stderr, expectedErr);
  // reindex + search: none of the outside document's words or titles are in the store
  const reindex = run('reindex', '--json');
  assert.equal(reindex.status, 0, reindex.stderr);
  for (const q of ['SECRET-BODY-OUTSIDE', 'OUTSIDE SECRET TITLE', 'SECOND OUTSIDE']) {
    const s = run('search', q, '--all', '--json');
    assert.equal(s.status, 0, s.stderr);
    const sp = JSON.parse(s.stdout);
    assert.equal(sp.total, 0, `search ${q} must not find outside content`);
    assert.equal(sp.hits.length, 0, `search ${q} must return no hit`);
  }
  const real = run('search', 'in-directory', '--all', '--json');
  assert.equal(real.status, 0, real.stderr);
  assert.ok(JSON.parse(real.stdout).hits.length >= 1, 'the in-directory notes are searchable');
});

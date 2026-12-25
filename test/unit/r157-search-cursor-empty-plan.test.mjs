import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTestStore } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * Round 157 (8.6.110) — cursor validation before the empty-plan shortcut.
 *
 * 8.6.109 added `CLI search --cursor`, but the registry probe found that `search()`'s "nothing searchable in this query"
 * shortcut (line ahead of the cursor check) returned an empty page before the cursor was looked at: `search x --cursor
 * garbage` printed `total=0 …` exit 0 (and opened a store on a fresh home) instead of refusing — the CLI's promise
 * "a rejected cursor is an error, never an empty page" held only for queries with searchable tokens. 8.6.110 moves the
 * cursor validation ahead of the shortcut and lets the CLI refuse an undecodable token before the store is opened.
 *
 * `search()` now: undecodable token → `{ ...emptyPage, error: 'cursor-invalid' }` for ANY query; a decodable cursor next
 * to a query whose plan is empty → `{ ...emptyPage, error: 'cursor-mismatch' }` (no result set exists for that query);
 * a no-cursor empty-plan query keeps its old zero page with no error. The CLI: an undecodable token is refused with
 * exit 2 + usage before `withStore` (a fresh home stays untouched, whatever the query), a valid token that `search()`
 * rejects as mismatch is refused with the mismatch sentence + usage — still never an empty page, `--json` included.
 */
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const USAGE = 'usage: dsh-loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
const INVALID = 'search: invalid cursor (pass the --cursor value printed by a previous search)';
const MISMATCH = 'search: cursor does not match this query or its filters (run the search again to get a fresh cursor)';
const runCli = (home, args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { cwd: home, encoding: 'utf8', timeout: 60_000 });
const refused = (r, firstLine) => {
  assert.equal(r.status, 2, `exit 2; got ${r.status}; stdout ${JSON.stringify(r.stdout.slice(0, 60))}; stderr ${r.stderr}`);
  assert.equal(r.stdout, '', 'nothing on stdout');
  assert.equal(r.stderr, `${firstLine}\n${USAGE}\n`, 'stderr = problem line + usage');
};
const unknownVersionToken = Buffer.from(JSON.stringify({ v: 99, o: 0, h: 'deadbeef' }), 'utf8').toString('base64url');
function fixture(t) {
  const opened = openTestStore(t);
  const s = opened.scopes;
  const fields = { scope: 'workspace', scopeKey: s.workspace, scopeLabel: s.labels.workspace, trustSource: 'tool', status: 'active', evidence: { quote: 'r157 q' } };
  for (let i = 1; i <= 3; i += 1) opened.store.write({ ...fields, class: 'episode', title: `rollout note ${i}`, body: `rollout r157cursor note ${i}.` });
  return { ...opened, fields };
}

test('search(): an undecodable cursor is cursor-invalid for ANY query, and a decodable cursor next to an empty-plan query is cursor-mismatch — while a no-cursor empty-plan query keeps its plain zero page', async (t) => {
  const h = fixture(t);
  const base = { scopeKeys: [h.scopes.workspace], statuses: ['active'], limit: 1 };
  // sanity: the chosen "no plan" queries really are the shortcut shape (no cursor → zero page, no error)
  for (const q of ['x', '!!!']) {
    const plain = await search(h.store, { ...base, query: q });
    assert.equal(plain.error, undefined, `empty-plan query ${JSON.stringify(q)} without a cursor keeps no error`);
    assert.equal(plain.total, 0);
    assert.equal(plain.returned, 0);
    assert.equal(plain.hasMore, false);
    assert.equal(plain.cursor, null);
    assert.deepEqual(plain.hits, []);
  }
  // a valid page-1 cursor from a real query
  const page1 = await search(h.store, { ...base, query: 'r157cursor' });
  assert.equal(page1.error, undefined);
  assert.equal(page1.total, 3);
  assert.equal(page1.returned, 1);
  assert.equal(page1.hasMore, true);
  assert.equal(typeof page1.cursor, 'string');
  // undecodable tokens are cursor-invalid even though the query plan is empty (8.6.109 returned a plain zero page here)
  for (const token of ['garbage', '', 'not-a-token', unknownVersionToken]) {
    for (const q of ['x', '!!!']) {
      const bad = await search(h.store, { ...base, query: q, cursor: token });
      assert.equal(bad.error, 'cursor-invalid', `query ${JSON.stringify(q)} cursor ${JSON.stringify(token.slice(0, 12))} → cursor-invalid`);
      assert.equal(bad.total, 0);
      assert.equal(bad.returned, 0);
      assert.equal(bad.hasMore, false);
      assert.equal(bad.cursor, null);
      assert.deepEqual(bad.hits, []);
    }
  }
  // a decodable cursor next to an empty-plan query cannot be continued: mismatch, not an empty page
  for (const q of ['x', '!!!']) {
    const wrong = await search(h.store, { ...base, query: q, cursor: page1.cursor });
    assert.equal(wrong.error, 'cursor-mismatch', `query ${JSON.stringify(q)} with a real cursor → cursor-mismatch`);
    assert.equal(wrong.total, 0);
    assert.equal(wrong.cursor, null);
    assert.deepEqual(wrong.hits, []);
  }
  // the normal paths are unchanged: the same query continues, another real query is a mismatch, no cursor at all works
  const page2 = await search(h.store, { ...base, query: 'r157cursor', cursor: page1.cursor });
  assert.equal(page2.error, undefined);
  assert.equal(page2.returned, 1);
  assert.notEqual(page2.hits[0].id, page1.hits[0].id);
  const otherQuery = await search(h.store, { ...base, query: 'rollout', cursor: page1.cursor });
  assert.equal(otherQuery.error, 'cursor-mismatch', 'a cursor from r157cursor does not continue a different real query');
  const noCursor = await search(h.store, { ...base, query: 'r157cursor', limit: 5 });
  assert.equal(noCursor.error, undefined);
  assert.equal(noCursor.returned, 3);
  assert.equal(noCursor.hasMore, false);
  assert.equal(noCursor.cursor, null);
});

test('CLI: an undecodable --cursor is refused with exit 2 + usage before the store is opened — fresh home stays untouched — even when the query would take the empty-plan shortcut', (t) => {
  const fresh = mkdtempSync(join(tmpdir(), 'loci-r157-fresh-'));
  t.after(() => rmSync(fresh, { recursive: true, force: true }));
  for (const q of ['x', '!!!', 'r157cursor']) {
    for (const args of [['--cursor', 'garbage'], ['--cursor', ''], ['--cursor='], ['--cursor'], ['--cursor', '--json'], ['--cursor', unknownVersionToken], [`--cursor=${unknownVersionToken}`]]) {
      refused(runCli(fresh, ['search', q, ...args]), INVALID);
    }
  }
  refused(runCli(fresh, ['search', 'x', '--cursor', 'garbage', '--cursor', 'garbage']), 'search: pass --cursor at most once');
  refused(runCli(fresh, ['search', 'x', '--cursr', 'garbage']), 'search: unknown option --cursr');
  assert.equal(existsSync(join(fresh, 'memory')), false, 'no refused invocation may create the memory directory of the fresh home');
});

test('CLI: a valid cursor from a real search reused with an empty-plan query is refused as a mismatch (exit 2 + usage, stdout empty, --json included) — never printed as total=0; a no-cursor empty-plan query still prints its zero page', (t) => {
  const h = fixture(t);
  const first = JSON.parse(runCli(h.home, ['search', 'r157cursor', '--limit', '1', '--json']).stdout);
  assert.equal(first.total, 3);
  assert.equal(first.hasMore, true);
  assert.equal(typeof first.cursor, 'string');
  for (const q of ['x', '!!!']) {
    refused(runCli(h.home, ['search', q, '--cursor', first.cursor]), MISMATCH);
    refused(runCli(h.home, ['search', q, '--cursor', first.cursor, '--json']), MISMATCH);
    refused(runCli(h.home, ['search', q, `--cursor=${first.cursor}`]), MISMATCH);
    // invalid token with the same empty-plan query is the invalid sentence (not a mismatch, not a zero page)
    refused(runCli(h.home, ['search', q, '--cursor', 'garbage', '--json']), INVALID);
    // and without a cursor the empty-plan query is still a plain zero page, exit 0
    const plain = runCli(h.home, ['search', q, '--json']);
    assert.equal(plain.status, 0, plain.stderr);
    const parsed = JSON.parse(plain.stdout);
    assert.equal(parsed.total, 0);
    assert.equal(parsed.returned, 0);
    assert.equal(parsed.hasMore, false);
    assert.equal(parsed.cursor, null);
    assert.equal(parsed.error, undefined);
  }
  // the good path still works right after the refusals: the same query + cursor returns page 2
  const second = JSON.parse(runCli(h.home, ['search', 'r157cursor', '--limit', '1', '--cursor', first.cursor, '--json']).stdout);
  assert.equal(second.error, undefined);
  assert.equal(second.returned, 1);
  assert.equal(second.hasMore, true);
  assert.notEqual(second.hits[0].id, first.hits[0].id);
});

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 156 (8.6.109) — CLI `dsh-loci search` learns `--cursor <token>`: the opaque pagination cursor `search()`
 * already returns (and MCP `loci_search` already accepts). The human output now hands the next token over as
 * `next cursor: <token>` when more hits exist (JSON carries it in the existing `cursor` field); `--cursor <token>`
 * and `--cursor=<token>` fetch the next page for the SAME query, read set and filters. The cursor is bound to the
 * query / scope / class / tag / as-of set — not to the page size — so `--limit` may change between pages. A rejected
 * cursor (invalid token, or a token from another query or filter set) is an error: exit 2, nothing on stdout, a
 * `search: …` line + usage on stderr — never an empty page that looks like "no more hits".
 */
const cli = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const USAGE = 'usage: dsh-loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
const runCli = (home, args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { cwd: home, encoding: 'utf8', timeout: 60_000 });
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);
const cursorLine = (stdout) => stdout.split('\n').find((l) => l.startsWith('next cursor: '));
const json = (r) => { assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout); };
const refused = (r, firstLine) => {
  assert.equal(r.status, 2, `exit 2; got ${r.status}; stderr ${r.stderr}`);
  assert.equal(r.stdout, '', 'nothing on stdout');
  assert.equal(r.stderr, `${firstLine}\n${USAGE}\n`, 'stderr = problem line + usage');
};

function setup(t) {
  const opened = openTestStore(t);
  const s = opened.scopes;
  const fields = { scope: 'workspace', scopeKey: s.workspace, scopeLabel: s.labels.workspace, trustSource: 'tool', status: 'active', evidence: { quote: 'r156 q' } };
  const ids = [];
  for (let i = 1; i <= 5; i += 1) {
    ids.push(opened.store.write({ ...fields, class: 'episode', title: `rollout note ${i}`, body: `rollout r156cursor note ${i}.`, tags: i % 2 === 0 ? ['even'] : ['odd'] }).entry.id);
  }
  opened.store.write({ ...fields, class: 'episode', title: 'other note', body: 'another r156othermarker note.' });
  return { ...opened, ids };
}

test('CLI search --cursor walks every page: the human output prints "next cursor: <token>" while hasMore, JSON carries cursor/limit/returned/hasMore/total, and following the tokens covers all hits exactly once', (t) => {
  const h = setup(t);
  const first = json(runCli(h.home, ['search', 'r156cursor', '--limit', '2', '--json']));
  assert.equal(first.total, 5);
  assert.equal(first.limit, 2);
  assert.equal(first.returned, 2);
  assert.equal(first.hasMore, true);
  assert.equal(typeof first.cursor, 'string');
  assert.ok(first.cursor.length > 10, 'cursor is a non-trivial opaque token');
  assert.equal(first.hits.length, 2);

  // human page 1: header names the explicit limit, the next cursor is printed last as `next cursor: <token>`
  const human1 = runCli(h.home, ['search', 'r156cursor', '--limit', '2']);
  assert.equal(human1.status, 0, human1.stderr);
  assert.ok(human1.stdout.split('\n')[0].endsWith(' · limit 2'), human1.stdout.split('\n')[0]);
  assert.equal(human1.stdout.split('\n')[0].includes(' · cursor'), false, 'no cursor note on a first page');
  assert.equal(cursorLine(human1.stdout), `next cursor: ${first.cursor}`, 'the printed token is the JSON cursor');
  assert.equal(hitIds(human1.stdout).length, 2);
  // the default page size (20) shows everything and prints no cursor line
  const humanAll = runCli(h.home, ['search', 'r156cursor']);
  assert.equal(humanAll.status, 0, humanAll.stderr);
  assert.equal(cursorLine(humanAll.stdout), undefined, 'no next cursor line when everything fits');
  assert.equal(hitIds(humanAll.stdout).length, 5);

  // page 2 via `--cursor <token>`
  const second = json(runCli(h.home, ['search', 'r156cursor', '--limit', '2', '--cursor', first.cursor, '--json']));
  assert.equal(second.total, 5, 'total stays the full match count on every page');
  assert.equal(second.returned, 2);
  assert.equal(second.hasMore, true);
  assert.equal(typeof second.cursor, 'string');
  assert.notEqual(second.cursor, first.cursor);
  const human2 = runCli(h.home, ['search', 'r156cursor', '--limit', '2', '--cursor', first.cursor]);
  assert.equal(human2.status, 0, human2.stderr);
  assert.ok(human2.stdout.split('\n')[0].endsWith(' · limit 2 · cursor'), 'a continued page is named in the header: ' + human2.stdout.split('\n')[0]);
  assert.equal(cursorLine(human2.stdout), `next cursor: ${second.cursor}`);
  assert.equal(hitIds(human2.stdout).length, 2);

  // page 3 via `--cursor=<token>` — the last page: hasMore false, no cursor line, JSON cursor null
  const third = json(runCli(h.home, ['search', 'r156cursor', '--limit', '2', `--cursor=${second.cursor}`, '--json']));
  assert.equal(third.total, 5);
  assert.equal(third.returned, 1);
  assert.equal(third.hasMore, false);
  assert.equal(third.cursor, null);
  const human3 = runCli(h.home, ['search', 'r156cursor', '--limit', '2', `--cursor=${second.cursor}`]);
  assert.equal(human3.status, 0, human3.stderr);
  assert.equal(cursorLine(human3.stdout), undefined, 'no next cursor line on the last page');
  assert.ok(human3.stdout.split('\n')[0].endsWith(' · limit 2 · cursor'));
  assert.equal(hitIds(human3.stdout).length, 1);

  // every hit appears on exactly one page, in the same order the unpaged search returns them
  const paged = [...first.hits, ...second.hits, ...third.hits].map((x) => x.id);
  assert.equal(paged.length, 5);
  assert.equal(new Set(paged).size, 5, 'no duplicates across pages');
  assert.deepEqual([...paged].sort(), [...h.ids].sort(), 'all five matching hits are covered');
  const full = json(runCli(h.home, ['search', 'r156cursor', '--json']));
  assert.deepEqual(paged, full.hits.map((x) => x.id), 'paging order equals the unpaged ranking');
  assert.equal(full.cursor, null);
  // the cursor token never leaks into the query text (page 2 returned hits, and carries no `cursor` word hit)
  assert.equal(human2.stdout.includes('r156cursor cursor note'), false);
});

test('the cursor is bound to query, read set and filters but not to the page size: --limit may change between pages, while another query/scope/class/tag/all/as-of is refused as a mismatch', (t) => {
  const h = setup(t);
  const first = json(runCli(h.home, ['search', 'r156cursor', '--limit', '2', '--json']));
  // same query + same read set, different page size: the next 3 hits come back and the set is exhausted
  const bigger = json(runCli(h.home, ['search', 'r156cursor', '--limit', '3', '--cursor', first.cursor, '--json']));
  assert.equal(bigger.limit, 3);
  assert.equal(bigger.returned, 3);
  assert.equal(bigger.hasMore, false);
  assert.equal(bigger.cursor, null);
  assert.equal([...first.hits, ...bigger.hits].length, 5);
  assert.equal(new Set([...first.hits, ...bigger.hits].map((x) => x.id)).size, 5);

  // a filtered search pages within its own filter set
  const tagged1 = json(runCli(h.home, ['search', 'r156cursor', '--tag', 'even', '--limit', '1', '--json']));
  assert.equal(tagged1.total, 2, 'two entries carry the even tag');
  assert.equal(tagged1.returned, 1);
  assert.equal(tagged1.hasMore, true);
  const tagged2 = json(runCli(h.home, ['search', 'r156cursor', '--tag', 'even', '--limit', '1', '--cursor', tagged1.cursor, '--json']));
  assert.equal(tagged2.returned, 1);
  assert.equal(tagged2.hasMore, false);
  assert.equal(tagged2.hits[0].id === tagged1.hits[0].id, false);
  assert.equal(h.ids.includes(tagged2.hits[0].id), true);

  // a scoped search pages within its scope
  const scoped1 = json(runCli(h.home, ['search', 'r156cursor', '--scope', 'workspace', '--limit', '2', '--json']));
  const scoped2 = json(runCli(h.home, ['search', 'r156cursor', '--scope', 'workspace', '--limit', '2', '--cursor', scoped1.cursor, '--json']));
  assert.equal(scoped1.total, 5);
  assert.equal(scoped2.returned, 2);
  assert.notEqual(scoped2.hits[0].id, scoped1.hits[0].id);

  const mismatch = 'search: cursor does not match this query or its filters (run the search again to get a fresh cursor)';
  const cases = [
    ['another query', ['search', 'r156othermarker', '--cursor', first.cursor]],
    ['another class', ['search', 'r156cursor', '--class', 'boundary', '--cursor', first.cursor]],
    ['a tag filter added', ['search', 'r156cursor', '--tag', 'even', '--cursor', first.cursor]],
    ['a scope filter added', ['search', 'r156cursor', '--scope', 'workspace', '--cursor', first.cursor]],
    ['--all instead of the default read set', ['search', 'r156cursor', '--all', '--cursor', first.cursor]],
    ['an as-of instant added', ['search', 'r156cursor', '--as-of', '2099-01-01', '--cursor', first.cursor]],
    ['a cursor from a tagged search reused without the tag', ['search', 'r156cursor', '--tag', 'odd', '--cursor', tagged1.cursor]],
    ['a cursor from --scope workspace reused with --scope global', ['search', 'r156cursor', '--scope', 'global', '--cursor', scoped1.cursor]],
  ];
  for (const [label, args] of cases) refused(runCli(h.home, args), mismatch);
});

test('invalid or repeated --cursor is refused with exit 2 + usage (never shown as an empty page), unknown options are still refused by name, and help documents --cursor', (t) => {
  const h = setup(t);
  const first = json(runCli(h.home, ['search', 'r156cursor', '--limit', '2', '--json']));
  const invalid = 'search: invalid cursor (pass the --cursor value printed by a previous search)';
  for (const [label, args] of [
    ['garbage token', ['--cursor', 'garbage']],
    ['empty token', ['--cursor', '']],
    ['empty = form', ['--cursor=']],
    ['missing value at the end', ['--cursor']],
    ['missing value before another flag', ['--cursor', '--json']],
    ['a well-formed token with an unknown version / shape', ['--cursor', Buffer.from(JSON.stringify({ v: 99, o: 0, h: 'deadbeef' }), 'utf8').toString('base64url')]],
  ]) {
    refused(runCli(h.home, ['search', 'r156cursor', ...args]), invalid);
  }
  refused(runCli(h.home, ['search', 'r156cursor', '--cursor', first.cursor, '--cursor', first.cursor]), 'search: pass --cursor at most once');
  refused(runCli(h.home, ['search', 'r156cursor', `--cursor=${first.cursor}`, `--cursor=${first.cursor}`]), 'search: pass --cursor at most once');
  // unknown options still refused by name (the new option does not open a hole)
  refused(runCli(h.home, ['search', 'r156cursor', '--cursr', first.cursor]), 'search: unknown option --cursr');
  refused(runCli(h.home, ['search', 'r156cursor', '--cursors', first.cursor]), 'search: unknown option --cursors');
  // a cursor without a query is not a query: usage only, exit 2
  let r = runCli(h.home, ['search', '--cursor', first.cursor, '--json']);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, '');
  assert.equal(r.stderr, USAGE + '\n');
  // help lists the new usage line and explains --cursor
  const help = runCli(h.home, ['help']);
  assert.equal(help.status, 0, help.stderr);
  assert.ok(help.stdout.includes('search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...'), 'help usage line lists --cursor');
  assert.ok(help.stdout.includes('--cursor <token> continues a previous page'), 'help explains --cursor');
  assert.ok(help.stdout.includes('next cursor: <token>'), 'help names the human next-cursor line');
  assert.ok(help.stdout.includes('invalid or mismatched cursor is'), 'help states that a rejected cursor is an error');
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { registerCommands } from '../../src/host/commands.js';
import { resolveScopes } from '../../src/host/scope.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 159 (8.6.112) — host `/loci search --cursor <token>` (and `--cursor=<token>`): the last surface without
 * pagination. The slash search used to dead-end when `hasMore` stayed true (`--limit` is capped at 50 and there was
 * no way to ask for the next page). Like the CLI (8.6.109) and MCP `loci_search`:
 *  - while more hits exist the text ends with `next cursor: <token>` (last line);
 *  - `--cursor <token>` / `--cursor=<token>` continues the same query, read set and filters; `--limit` may change
 *    between pages (the cursor is not bound to the page size);
 *  - a continued page names itself in the header: ` · cursor` after ` · limit <n>` when --limit is explicit;
 *  - a rejected cursor is an error (kind error), never an empty page: `search: invalid cursor (pass the --cursor value
 *    printed by a previous search)` for an undecodable token (any query, including the empty-plan x / !!!), and
 *    `search: cursor does not match this query or its filters (run the search again to get a fresh cursor)` for a token
 *    from another query / read set / filter set — both followed by the slash usage line;
 *  - repeated `--cursor` -> `search: pass --cursor at most once` + usage; unknown options still refused by name;
 *    a cursor token never joins the query words and never appears in the query text.
 */
const USAGE = 'usage: /loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
const INVALID = 'search: invalid cursor (pass the --cursor value printed by a previous search)';
const MISMATCH = 'search: cursor does not match this query or its filters (run the search again to get a fresh cursor)';
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);
const nextCursor = (text) => { const lines = text.split('\n'); const last = lines[lines.length - 1] || ''; const m = last.match(/^next cursor: (\S+)$/); return m ? m[1] : undefined; };

function setup(t) {
  const opened = openTestStore(t);
  const s = resolveScopes({ sessionId: 'r159-agent', cwd: opened.home });
  const fields = { scope: 'workspace', scopeKey: s.workspace, scopeLabel: s.labels.workspace, trustSource: 'tool', status: 'active', evidence: { quote: 'r159 q' } };
  const ids = [];
  for (let i = 1; i <= 5; i += 1) ids.push(opened.store.write({ ...fields, class: 'episode', title: `rollout note ${i}`, body: `rollout r159cursor note ${i}.`, tags: i % 2 === 0 ? ['even'] : ['odd'] }).entry.id);
  opened.store.write({ ...fields, class: 'episode', title: 'other note', body: 'another r159othermarker note.' });
  const defs = [];
  const ctx = { get: (name) => (name === 'commands' ? { register: (def) => { defs.push(def); return () => {}; } } : undefined) };
  const dispose = registerCommands(ctx, { store: opened.store, paths: opened.paths, config: (key) => DEFAULTS[key], log: undefined });
  const def = defs.find((d) => d.name === 'loci');
  const agent = { session: { id: 'r159-agent', header: { cwd: opened.home } } };
  const slash = async (rawInput) => def.handler({ rawInput, agent });
  t.after(() => dispose());
  return { ...opened, ids, slash };
}
const errorText = (r) => { assert.equal(r.kind, 'error', `expected kind error; got ${r.kind}: ${String(r.text).slice(0, 120)}`); return r.text; };

test('/loci search --cursor walks every page: "next cursor: <token>" is the last line while hasMore, a continued page says " · cursor" in the header (after " · limit"), --limit may change between pages and --tag paging stays inside its tag set', async (t) => {
  const h = setup(t);
  // default page: everything fits (5 < default limit 10) — no cursor line, plain header
  const all = await h.slash('search r159cursor');
  assert.equal(all.kind, 'success', all.text);
  assert.equal(all.text.split('\n')[0], 'total=5 returned=5 hasMore=false');
  assert.equal(nextCursor(all.text), undefined, 'no next cursor line when everything fits');
  assert.equal(all.text.includes(' · cursor'), false, 'no cursor note on a first page');
  const fullOrder = hitIds(all.text);
  assert.equal(fullOrder.length, 5);

  // page 1: limit 2 → 2 hits, hasMore true, last line is the next cursor token
  const p1 = await h.slash('search r159cursor --limit 2');
  assert.equal(p1.kind, 'success', p1.text);
  assert.equal(p1.text.split('\n')[0], 'total=5 returned=2 hasMore=true · limit 2');
  const cur1 = nextCursor(p1.text);
  assert.ok(typeof cur1 === 'string' && cur1.length > 10, 'next cursor is the last line:\n' + p1.text);
  assert.equal(p1.text.includes(' · cursor'), false, 'first page has no cursor note');
  const ids1 = hitIds(p1.text);
  assert.equal(ids1.length, 2);
  // the token is long enough that it cannot be a hit; it is not repeated as a query word
  assert.equal(p1.text.split('\n')[0].includes(cur1), false);

  // page 2 via `--cursor <token>` (space form), same limit: header names the continued page
  const p2 = await h.slash(`search r159cursor --limit 2 --cursor ${cur1}`);
  assert.equal(p2.kind, 'success', p2.text);
  assert.equal(p2.text.split('\n')[0], 'total=5 returned=2 hasMore=true · limit 2 · cursor');
  const cur2 = nextCursor(p2.text);
  assert.ok(typeof cur2 === 'string' && cur2.length > 10 && cur2 !== cur1, 'second page prints a new next cursor');
  const ids2 = hitIds(p2.text);
  assert.equal(ids2.length, 2);

  // page 3 via `--cursor=<token>` (equals form): last page, no next cursor line, header still names · cursor
  const p3 = await h.slash(`search r159cursor --limit 2 --cursor=${cur2}`);
  assert.equal(p3.kind, 'success', p3.text);
  assert.equal(p3.text.split('\n')[0], 'total=5 returned=1 hasMore=false · limit 2 · cursor');
  assert.equal(nextCursor(p3.text), undefined, 'last page prints no next cursor line');
  const ids3 = hitIds(p3.text);
  assert.equal(ids3.length, 1);

  // paging covers every hit exactly once, in the same order as the unpaged search
  const paged = [...ids1, ...ids2, ...ids3];
  assert.equal(new Set(paged).size, 5, 'no duplicates across pages');
  assert.deepEqual(paged, fullOrder, 'paged order equals the unpaged ranking order');
  assert.deepEqual([...paged].sort(), [...h.ids].sort(), 'all five matching hits are covered');

  // --limit may change between pages: page-2 cursor with limit 3 returns the remaining 3 hits and ends the walk
  const bigger = await h.slash(`search r159cursor --limit 3 --cursor ${cur1}`);
  assert.equal(bigger.kind, 'success', bigger.text);
  assert.equal(bigger.text.split('\n')[0], 'total=5 returned=3 hasMore=false · limit 3 · cursor');
  assert.equal(nextCursor(bigger.text), undefined);
  assert.equal(hitIds(bigger.text).length, 3);
  assert.equal(new Set([...ids1, ...hitIds(bigger.text)]).size, 5);

  // the default page size (10) on a continued page: no limit note, header ends with · cursor
  const noLimitNote = await h.slash(`search r159cursor --cursor ${cur1}`);
  assert.equal(noLimitNote.kind, 'success', noLimitNote.text);
  assert.equal(noLimitNote.text.split('\n')[0], 'total=5 returned=3 hasMore=false · cursor', 'without --limit the header names only · cursor');

  // a tagged search pages inside its own tag set
  const t1 = await h.slash('search r159cursor --tag even --limit 1');
  assert.equal(t1.kind, 'success', t1.text);
  assert.equal(t1.text.split('\n')[0], 'total=2 returned=1 hasMore=true · tags even · limit 1');
  const tc = nextCursor(t1.text);
  assert.ok(typeof tc === 'string' && tc.length > 10);
  const t2 = await h.slash(`search r159cursor --tag even --limit 1 --cursor ${tc}`);
  assert.equal(t2.kind, 'success', t2.text);
  assert.equal(t2.text.split('\n')[0], 'total=2 returned=1 hasMore=false · tags even · limit 1 · cursor');
  assert.equal(nextCursor(t2.text), undefined);
  assert.equal(hitIds(t2.text).length, 1);
  assert.notEqual(hitIds(t2.text)[0], hitIds(t1.text)[0]);
});

test('/loci search refuses a cursor from another query, read set, class, tags or as-of — and with an empty-plan query — as the mismatch error (never an empty page); the matching continuation still works', async (t) => {
  const h = setup(t);
  const p1 = await h.slash('search r159cursor --limit 2');
  const cur = nextCursor(p1.text);
  assert.ok(typeof cur === 'string' && cur.length > 10);
  const tagged = await h.slash('search r159cursor --tag even --limit 1');
  const tagCur = nextCursor(tagged.text);
  const scoped = await h.slash('search r159cursor --scope workspace --limit 2');
  const scopeCur = nextCursor(scoped.text);
  assert.ok(typeof tagCur === 'string' && typeof scopeCur === 'string');
  const cases = [
    `search r159othermarker --cursor ${cur}`,
    `search r159cursor --class boundary --cursor ${cur}`,
    `search r159cursor --tag even --cursor ${cur}`,
    `search r159cursor --scope workspace --cursor ${cur}`,
    `search r159cursor --all --cursor ${cur}`,
    `search r159cursor --as-of 2099-01-01 --cursor ${cur}`,
    `search x --cursor ${cur}`,
    `search !!! --cursor ${cur}`,
    `search r159cursor --tag odd --cursor ${tagCur}`,
    `search r159cursor --scope global --cursor ${scopeCur}`,
    `search r159cursor --class episode --all --limit 2 --cursor=${cur}`,
  ];
  for (const raw of cases) {
    const r = await h.slash(raw);
    assert.equal(errorText(r), `${MISMATCH}\n${USAGE}`, raw);
    assert.equal(/^(total=|m_)/m.test(r.text), false, `${raw} → not rendered as a result page`);
  }
  // the matching continuation right after the refusals still returns page 2
  const good = await h.slash(`search r159cursor --limit 2 --cursor ${cur}`);
  assert.equal(good.kind, 'success', good.text);
  assert.equal(good.text.split('\n')[0], 'total=5 returned=2 hasMore=true · limit 2 · cursor');
  assert.equal(hitIds(good.text).length, 2);
  assert.equal(new Set([...hitIds(p1.text), ...hitIds(good.text)]).size, 4);
});

test('/loci search refuses an undecodable cursor with the invalid-cursor error + usage for any query (including empty-plan x and !!!), repeated --cursor and unknown options still refused, and help documents --cursor', async (t) => {
  const h = setup(t);
  const unknownVersion = Buffer.from(JSON.stringify({ v: 99, o: 0, h: 'deadbeef' }), 'utf8').toString('base64url');
  for (const q of ['r159cursor', 'x', '!!!']) {
    for (const suffix of ['--cursor garbage', '--cursor=', '--cursor', '--cursor --limit 2', `--cursor ${unknownVersion}`, `--cursor=${unknownVersion}`]) {
      const r = await h.slash(`search ${q} ${suffix}`);
      assert.equal(errorText(r), `${INVALID}\n${USAGE}`, `query ${q} ${suffix}`);
      assert.equal(r.text.includes('total='), false, 'not rendered as a result header');
      assert.equal(r.text.includes('hasMore='), false, 'not rendered as a page');
    }
  }
  assert.equal(errorText(await h.slash('search r159cursor --cursor a --cursor b')), `search: pass --cursor at most once\n${USAGE}`);
  assert.equal(errorText(await h.slash('search r159cursor --cursor=a --cursor=b')), `search: pass --cursor at most once\n${USAGE}`);
  assert.equal(errorText(await h.slash('search r159cursor --cursr abc')), `search: unknown option --cursr\n${USAGE}`);
  assert.equal(errorText(await h.slash('search r159cursor --cursors abc')), `search: unknown option --cursors\n${USAGE}`);
  // a well-formed cursor without a query: usage line alone, as before
  const p1 = await h.slash('search r159cursor --limit 2');
  const cur = nextCursor(p1.text);
  assert.equal(errorText(await h.slash(`search --cursor ${cur}`)), USAGE);
  // and the good call still works after all those refusals
  const good = await h.slash(`search r159cursor --limit 3 --cursor ${cur}`);
  assert.equal(good.kind, 'success', good.text);
  assert.equal(good.text.split('\n')[0], 'total=5 returned=3 hasMore=false · limit 3 · cursor');
  assert.equal(hitIds(good.text).length, 3);
  // help carries the new usage line and explains --cursor
  const help = await h.slash('help');
  assert.equal(help.kind, 'success', help.text);
  assert.ok(help.text.includes('search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...'), 'help usage line lists --cursor');
  assert.ok(help.text.includes('--cursor <token> continues a previous page'), 'help explains --cursor');
  assert.ok(help.text.includes('next cursor: <token>'), 'help names the next-cursor line');
  assert.ok(help.text.includes('invalid or mismatched cursor is refused'), 'help says a rejected cursor is refused');
});

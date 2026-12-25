import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { registerCommands } from '../../src/host/commands.js';
import { resolveScopes } from '../../src/host/scope.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Round 149 (8.6.102) — host `/loci search` gains `--limit <1-50>` (and `--limit=…`): the slash search used to
 * dead-end at ten hits with `hasMore=true` and no way to ask for more; the range matches the MCP `loci_search` limit
 * argument (1..50). An explicit --limit is named in the header (` · limit <n>`, last note: as of → all scopes → scope
 * → class → tags → limit); the default page (no flag) prints the header without a limit note exactly as before.
 * Whole numbers 1..50 only (no sign, decimal point or exponent); repeated → `search: pass --limit at most once`;
 * anything else → `search: --limit must be a whole number from 1 to 50` + usage. Validation order: class → tag →
 * as-of → scope → limit → --all/--scope conflict → missing query.
 */
const USAGE = 'usage: /loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);

function setup(t) {
  const clock = { now: Date.UTC(2026, 11, 24, 12, 0, 0) }; // 2026-12-24T12:00:00Z
  const opened = openTestStore(t, {}, { now: () => clock.now });
  const s = resolveScopes({ sessionId: 'r149-agent', cwd: opened.home });
  const fields = { scope: 'workspace', scopeKey: s.workspace, scopeLabel: s.labels.workspace, trustSource: 'tool', status: 'active', evidence: { quote: 'r149 q' } };
  const episodes = [];
  for (let i = 1; i <= 12; i += 1) episodes.push(opened.store.write({ ...fields, class: 'episode', title: `limit note ${i}`, body: `limit rollout r149marker note ${i}.`, tags: [i <= 10 ? 'deploy' : 'misc'] }).entry);
  const boundary = opened.store.write({ ...fields, class: 'boundary', title: 'limit boundary note', body: 'limit boundary r149marker.', tags: ['deploy'] }).entry;
  clock.now += 3_600_000; // 13:00Z
  opened.store.update(episodes[0].id, { title: 'limit note 1 v2', body: 'updated limit rollout r149marker note 1.' });
  const defs = [];
  const ctx = { get: (name) => (name === 'commands' ? { register: (def) => { defs.push(def); return () => {}; } } : undefined) };
  const dispose = registerCommands(ctx, { store: opened.store, paths: opened.paths, config: (key) => DEFAULTS[key], log: undefined });
  const def = defs.find((d) => d.name === 'loci');
  const agent = { session: { id: 'r149-agent', header: { cwd: opened.home } } };
  const slash = async (rawInput) => def.handler({ rawInput, agent });
  return { ...opened, episodes, boundary, slash, dispose, clock };
}

test('/loci search --limit widens the page (1..50), default stays 10 with hasMore=true, and an explicit --limit is named in the header', async (t) => {
  const h = setup(t);
  try {
    const allIds = [...h.episodes.map((e) => e.id), h.boundary.id];
    // default page: 10 of 13, hasMore=true, NO limit note (unchanged header)
    const def = await h.slash('search r149marker');
    assert.equal(def.kind, 'success', def.text);
    assert.equal(def.text.split('\n')[0], 'total=13 returned=10 hasMore=true');
    assert.equal(hitIds(def.text).length, 10);
    assert.equal(hitIds(def.text)[0], h.episodes[0].id, 'the edited episode ranks first and shows its present title');
    assert.ok(def.text.includes('limit note 1 v2'));
    // --limit 3 → three hits, still more
    const three = await h.slash('search r149marker --limit 3');
    assert.equal(three.kind, 'success', three.text);
    assert.equal(three.text.split('\n')[0], 'total=13 returned=3 hasMore=true · limit 3');
    const threeIds = hitIds(three.text);
    assert.equal(threeIds.length, 3);
    assert.equal(new Set(threeIds).size, 3, 'no duplicate hits');
    assert.equal(threeIds.every((id) => allIds.includes(id)), true);
    assert.equal(threeIds[0], h.episodes[0].id);
    // --limit=50 (max, = form) → every hit, no more
    const fifty = await h.slash('search r149marker --limit=50');
    assert.equal(fifty.kind, 'success', fifty.text);
    assert.equal(fifty.text.split('\n')[0], 'total=13 returned=13 hasMore=false · limit 50');
    assert.deepEqual(hitIds(fifty.text).sort(), [...allIds].sort(), 'the full page covers all 13 hits');
    // --limit 1 → one hit
    const one = await h.slash('search r149marker --limit 1');
    assert.equal(one.text.split('\n')[0], 'total=13 returned=1 hasMore=true · limit 1');
    assert.deepEqual(hitIds(one.text), [h.episodes[0].id]);
    // explicit --limit 10 is the default size but is still named (the caller asked for it)
    const explicitTen = await h.slash('search r149marker --limit 10');
    assert.equal(explicitTen.text.split('\n')[0], 'total=13 returned=10 hasMore=true · limit 10');
    assert.equal(hitIds(explicitTen.text).length, 10);
    // --limit 12 → exactly one short
    const twelve = await h.slash('search r149marker --limit 12');
    assert.equal(twelve.text.split('\n')[0], 'total=13 returned=12 hasMore=true · limit 12');
    assert.equal(hitIds(twelve.text).length, 12);
    // the limit value never joins the query text; an option before the query words (after the verb) works too
    const before = await h.slash('search --limit 3 r149marker');
    assert.equal(before.kind, 'success', before.text);
    assert.equal(before.text.split('\n')[0], 'total=13 returned=3 hasMore=true · limit 3');
  } finally { h.dispose(); }
});

test('/loci search --limit combines with --tag / --class / --all / --scope / --as-of; header note order is as of → all scopes → scope → class → tags → limit', async (t) => {
  const h = setup(t);
  try {
    const deployIds = [...h.episodes.slice(0, 10).map((e) => e.id), h.boundary.id];
    // tag filter narrows the total first (10 episodes tagged deploy + the boundary = 11), then limit
    const tagged = await h.slash('search r149marker --limit 20 --tag deploy');
    assert.equal(tagged.kind, 'success', tagged.text);
    assert.equal(tagged.text.split('\n')[0], 'total=11 returned=11 hasMore=false · tags deploy · limit 20');
    assert.deepEqual(hitIds(tagged.text).sort(), [...deployIds].sort());
    // class filter + limit
    const eps = await h.slash('search r149marker --class episode --limit 5');
    assert.equal(eps.text.split('\n')[0], 'total=12 returned=5 hasMore=true · class episode · limit 5');
    assert.equal(hitIds(eps.text).length, 5);
    assert.equal(hitIds(eps.text).every((id) => h.episodes.some((e) => e.id === id)), true, 'only episodes under --class episode');
    const bounds = await h.slash('search r149marker --class boundary --limit 50');
    assert.equal(bounds.text.split('\n')[0], 'total=1 returned=1 hasMore=false · class boundary · limit 50');
    assert.deepEqual(hitIds(bounds.text), [h.boundary.id]);
    // --all + limit
    const all = await h.slash('search r149marker --all --limit 2');
    assert.equal(all.text.split('\n')[0], 'total=13 returned=2 hasMore=true · all scopes · limit 2');
    assert.equal(hitIds(all.text).length, 2);
    // --scope + limit
    const scoped = await h.slash('search r149marker --scope workspace --limit 2');
    assert.equal(scoped.text.split('\n')[0], 'total=13 returned=2 hasMore=true · scope workspace · limit 2');
    // everything at once: note order as of → scope → class → tags → limit
    const combo = await h.slash('search r149marker --tag deploy --scope workspace --class episode --as-of 2026-12-24T12:30:00Z --limit 2');
    assert.equal(combo.kind, 'success', combo.text);
    assert.equal(combo.text.split('\n')[0], 'total=10 returned=2 hasMore=true · as of 2026-12-24T12:30:00.000Z · scope workspace · class episode · tags deploy · limit 2');
    assert.equal(hitIds(combo.text).length, 2);
    assert.ok(combo.text.includes('· limit note 1\n'), 'at 12:30Z the edited episode still shows its old title:\n' + combo.text);
    assert.equal(combo.text.includes('limit note 1 v2'), false, 'present title is not shown in the as-of answer');
    // as-of before anything was written: zero hits, header still names the explicit limit, no withheld notice
    const early = await h.slash('search r149marker --as-of 2026-12-24T11:00:00Z --limit 3');
    assert.equal(early.kind, 'success', early.text);
    assert.equal(early.text.split('\n')[0], 'total=0 returned=0 hasMore=false · as of 2026-12-24T11:00:00.000Z · limit 3');
    assert.ok(early.text.split('\n').includes('no match'));
    // no --limit → no limit note, even when the default page is truncated
    const noLimit = await h.slash('search r149marker --class episode');
    assert.equal(noLimit.text.split('\n')[0], 'total=12 returned=10 hasMore=true · class episode');
    assert.equal(noLimit.text.split('\n')[0].includes('· limit'), false);
  } finally { h.dispose(); }
});

test('/loci search refuses bad or repeated --limit values (problem line + usage), validates class → tag → as-of → scope → limit → --all conflict → query, and help lists --limit', async (t) => {
  const h = setup(t);
  try {
    const badLimit = `search: --limit must be a whole number from 1 to 50\n${USAGE}`;
    for (const input of [
      'search r149marker --limit 0',
      'search r149marker --limit 51',
      'search r149marker --limit -1',
      'search r149marker --limit +5',
      'search r149marker --limit 10.5',
      'search r149marker --limit 1e2',
      'search r149marker --limit abc',
      'search r149marker --limit 20abc',
      'search r149marker --limit=',
      'search r149marker --limit',
      'search r149marker --limit --class boundary',
      'search r149marker --limit 9999999999999999999999',
    ]) {
      const r = await h.slash(input);
      assert.equal(r.kind, 'error', `${input} → error; got ${r.kind}: ${r.text}`);
      assert.equal(r.text, badLimit, `${input} message`);
    }
    for (const input of ['search r149marker --limit 3 --limit=5', 'search r149marker --limit 3 --limit 4']) {
      const r = await h.slash(input);
      assert.equal(r.kind, 'error', input);
      assert.equal(r.text, `search: pass --limit at most once\n${USAGE}`, input);
    }
    // validation order: class → tag → as-of → scope → limit → --all conflict → missing query
    assert.equal((await h.slash('search r149marker --limit 0 --class bogus')).text, `search: unknown class "bogus" (expected episode, boundary or procedure)\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --limit 0 --tag= --class boundary')).text, `search: --tag needs a non-empty tag name\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --limit 0 --as-of not-a-date')).text, `search: --as-of must be an ISO 8601 date or timestamp\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --limit 0 --scope bogus')).text, `search: unknown scope "bogus" (expected session, workspace, project or global)\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --limit 0 --all --scope session')).text, badLimit, 'limit is validated before the --all/--scope conflict');
    assert.equal((await h.slash('search r149marker --all --scope session --limit 2')).text, `search: pass either --all or --scope, not both\n${USAGE}`);
    assert.equal((await h.slash('search --limit 5')).text, USAGE, 'options without query words return just the usage line');
    // unknown-option and older refusals unchanged
    assert.equal((await h.slash('search r149marker --limit-x 5')).text, `search: unknown option --limit-x\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --json')).text, `search: unknown option --json\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --as-of not-a-date')).text, `search: --as-of must be an ISO 8601 date or timestamp\n${USAGE}`);
    assert.equal((await h.slash('search r149marker --bogus')).text, `search: unknown option --bogus\n${USAGE}`);
    // help lists the extended usage line and the limit explanation, older lines intact
    const help = await h.slash('help');
    assert.equal(help.kind, 'success', help.text);
    assert.ok(help.text.includes('search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...   search the store'), 'help usage line:\n' + help.text);
    assert.ok(help.text.includes('--limit 1..50 sets how many hits are returned (default 10; hasMore says more matched)'), 'help explains --limit');
    assert.ok(help.text.includes('--scope narrows to one scope kind (session, workspace, project or global); not with --all'), 'help keeps --scope explanation');
    assert.ok(help.text.includes('--all searches every scope; --as-of reads the revision current at an ISO 8601 instant'), 'help keeps --all/--as-of explanation');
    assert.ok(help.text.includes('--class keeps one class; --tag (repeatable) keeps entries carrying every named tag'), 'help keeps class/tag explanation');
  } finally { h.dispose(); }
});

import assert from 'node:assert/strict';
import { existsSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { registerCommands } from '../../src/host/commands.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 150 (8.6.103) — `/loci` argument hygiene for the subcommands that take no arguments.
 * Before: `/loci export --bogus` exported for real, `/loci maintenance --bogus` ran a maintenance pass, and
 * `/loci stats extra` / `doctor x` / `review --all` silently ignored what followed. Now each of stats, doctor,
 * review, export and maintenance refuses unexpected arguments *before doing any work*:
 *   `<verb>: unexpected argument <first token>\nusage: /loci <verb>`  (kind: error).
 * An unknown verb is an error with the help text (`loci: unknown command "<verb>"\n<HELP>`) instead of a silent help
 * dump; empty input, `help`, `HELP`, `--help`, `-h` still return the help as a success, and `help <anything>` stays
 * tolerant. `search` keeps its own option parser and messages (not intercepted by the guard).
 */
const SEARCH_USAGE = 'usage: /loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';

function setup(t) {
  const opened = openTestStore(t);
  const fields = workspaceFields(opened.scopes);
  const entry = opened.store.write({ ...fields, class: 'episode', trustSource: 'tool', status: 'active', title: 'hygiene note', body: 'rollout r150marker hygiene.', evidence: { quote: 'r150 q' } }).entry;
  const defs = [];
  const ctx = { get: (name) => (name === 'commands' ? { register: (def) => { defs.push(def); return () => {}; } } : undefined) };
  const dispose = registerCommands(ctx, { store: opened.store, paths: opened.paths, config: (key) => DEFAULTS[key], log: undefined });
  const def = defs.find((d) => d.name === 'loci');
  const agent = { session: { id: 'r150-agent', header: { cwd: opened.home } } };
  const slash = async (rawInput) => def.handler({ rawInput, agent });
  const countMarkdown = () => (existsSync(opened.paths.markdown) ? readdirSync(opened.paths.markdown, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).length : 0);
  return { ...opened, entry, slash, dispose, countMarkdown };
}

test('/loci stats / doctor / review / export / maintenance refuse unexpected arguments before doing anything; export on refusal writes no files; the bare commands still work', async (t) => {
  const h = setup(t);
  try {
    const unexpected = (name, token) => `${name}: unexpected argument ${token}\nusage: /loci ${name}`;
    const before = h.countMarkdown();
    assert.equal(before, 0, 'fixture: no markdown export exists yet');
    // every no-argument subcommand refuses an option or a stray word, naming the first offending token
    const cases = [
      ['stats --bogus', 'stats', '--bogus'],
      ['stats x', 'stats', 'x'],
      ['stats --bogus --more', 'stats', '--bogus'],
      ['doctor --fix', 'doctor', '--fix'],
      ['doctor x', 'doctor', 'x'],
      // 8.6.104: review accepts the bare --all switch (covered by r151); any other argument is still refused
      ['review --json', 'review', '--json'],
      ['review --limit 3', 'review', '--limit'],
      ['review x', 'review', 'x'],
      ['maintenance --bogus', 'maintenance', '--bogus'],
      ['maintenance x', 'maintenance', 'x'],
      ['export --bogus', 'export', '--bogus'],
      ['export extra', 'export', 'extra'],
      ['export --out x', 'export', '--out'],
      // verb is case-insensitive; leading/trailing/multiple spaces are tolerated by the split
      ['STATS --bogus', 'stats', '--bogus'],
      ['  export   --bogus  ', 'export', '--bogus'],
    ];
    for (const [input, name, token] of cases) {
      const r = await h.slash(input);
      assert.equal(r.kind, 'error', `${input} → error; got ${r.kind}: ${r.text}`);
      assert.equal(r.text, unexpected(name, token), `${input} message`);
      assert.equal(r.text.endsWith(`usage: /loci ${name}`), true);
    }
    assert.equal(h.countMarkdown(), before, 'a refused export must not write any markdown projection file');
    // the bare commands still work
    const stats = await h.slash('stats');
    assert.equal(stats.kind, 'success', stats.text);
    assert.ok(stats.text.includes('status: active=1'), stats.text);
    assert.ok(stats.text.includes('class: episode=1'), stats.text);
    const doctor = await h.slash('doctor');
    assert.ok(doctor.text.startsWith('loci doctor:'), 'doctor still runs and prints its report:\n' + doctor.text.slice(0, 120));
    assert.equal(doctor.text.includes('unexpected argument'), false);
    const review = await h.slash('review');
    assert.equal(review.kind, 'success', review.text);
    assert.ok(review.text.includes('withheld (quarantined) · 0'), review.text);
    assert.ok(review.text.includes('archived · 0'), review.text);
    const maintenance = await h.slash('maintenance');
    assert.equal(maintenance.kind, 'success', maintenance.text);
    assert.ok(maintenance.text.startsWith('maintenance: {'), maintenance.text);
    // export with no arguments really exports (and then refusal still leaves the files untouched)
    const exported = await h.slash('export');
    assert.equal(exported.kind, 'success', exported.text);
    assert.ok(exported.text.startsWith('wrote '), exported.text);
    const after = h.countMarkdown();
    assert.ok(after > before, 'a real /loci export writes its markdown files');
    const refusedAgain = await h.slash('export --bogus');
    assert.equal(refusedAgain.kind, 'error');
    assert.equal(h.countMarkdown(), after, 'a refused export after a real one writes nothing more');
  } finally { h.dispose(); }
});

test('/loci unknown verbs are errors that carry the help text; empty input, help, HELP, --help, -h and "help <word>" still return the help as a success', async (t) => {
  const h = setup(t);
  try {
    const help = await h.slash('help');
    assert.equal(help.kind, 'success', help.text);
    assert.ok(help.text.startsWith('loci <command>'), help.text.slice(0, 80));
    for (const input of ['', '   ', 'help', 'HELP', 'help search', '--help', '-h']) {
      const r = await h.slash(input);
      assert.equal(r.kind, 'success', `${JSON.stringify(input)} should still be help; got ${r.kind}: ${r.text.slice(0, 80)}`);
      assert.equal(r.text, help.text, `${JSON.stringify(input)} returns the full help text`);
    }
    // typos and unknown words: an error naming the verb (original spelling) followed by the help text
    for (const [input, verb] of [['serach foo', 'serach'], ['xyz', 'xyz'], ['Serach', 'Serach'], ['statsx', 'statsx'], ['--bogus', '--bogus']]) {
      const r = await h.slash(input);
      assert.equal(r.kind, 'error', `${input} → error; got ${r.kind}`);
      assert.equal(r.text, `loci: unknown command "${verb}"\n${help.text}`, `${input} message`);
      assert.equal(r.text.includes('unexpected argument'), false, 'an unknown verb is not reported as an unexpected argument');
    }
    assert.equal(h.countMarkdown(), 0, 'unknown verbs never trigger export or any other action');
  } finally { h.dispose(); }
});

test('/loci search keeps its own option parser and messages (not intercepted by the argument guard); valid search forms still work', async (t) => {
  const h = setup(t);
  try {
    const unknown = await h.slash('search r150marker --bogus');
    assert.equal(unknown.kind, 'error', unknown.text);
    assert.equal(unknown.text, `search: unknown option --bogus\n${SEARCH_USAGE}`);
    const badLimit = await h.slash('search r150marker --limit 0');
    assert.equal(badLimit.kind, 'error');
    assert.equal(badLimit.text, `search: --limit must be a whole number from 1 to 50\n${SEARCH_USAGE}`);
    const conflict = await h.slash('search r150marker --all --scope session');
    assert.equal(conflict.kind, 'error');
    assert.equal(conflict.text, `search: pass either --all or --scope, not both\n${SEARCH_USAGE}`);
    const noQuery = await h.slash('search');
    assert.equal(noQuery.kind, 'error');
    assert.equal(noQuery.text, SEARCH_USAGE, 'search with no arguments returns just its usage line');
    // valid search: verb is case-insensitive, options work, the guard does not treat its options as stray arguments
    const ok = await h.slash('SEARCH r150marker --limit 5');
    assert.equal(ok.kind, 'success', ok.text);
    assert.equal(ok.text.split('\n')[0], 'total=1 returned=1 hasMore=false · limit 5');
    assert.ok(ok.text.includes(`${h.entry.id} · episode · `), ok.text);
    assert.ok(ok.text.includes('hygiene note'), ok.text);
    const plain = await h.slash('search r150marker');
    assert.equal(plain.kind, 'success');
    assert.equal(plain.text.split('\n')[0], 'total=1 returned=1 hasMore=false');
  } finally { h.dispose(); }
});

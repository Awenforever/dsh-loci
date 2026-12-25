import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { registerCommands } from '../../src/host/commands.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 143 (8.6.98) — unknown `--…` options on the two text search commands are refused instead of being ignored or
 * folded into the query:
 *  - CLI `dsh-loci search`: before, every `--foo` it did not know was silently skipped, so `search rollout --clas boundary`
 *    dropped `--clas` and searched "rollout boundary"; now stderr is `search: unknown option <token>` + the usage line,
 *    exit 2, nothing on stdout. Recognised options stay: --home, --as-of, --all, --json, --class, --tag (plus the =
 *    forms of --class / --tag).
 *  - host `/loci search`: before, an unknown `--foo` became part of the query text and usually answered "no match";
 *    now kind 'error' with `search: unknown option <token>` + the usage line. Recognised: --class, --tag (and = forms);
 *    since 8.6.99 also --all and --as-of (see r146), so --all is no longer in the unknown list below.
 * Known options keep working; `show`'s own unknown-option refusal is untouched.
 */
const repo = join(import.meta.dirname, '..', '..');
const cli = join(repo, 'scripts', 'cli.mjs');
// 8.6.107: CLI search gained --scope and --limit (r154), so its usage line lists them too.
const CLI_USAGE = 'usage: dsh-loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
// 8.6.99: /loci search gained --all and --as-of (r146), so the usage line lists them too; --all is no longer unknown.
const SLASH_USAGE = 'usage: /loci search <query> [--all] [--as-of <iso>] [--scope <session|workspace|project|global>] [--limit <1-50>] [--cursor <token>] [--class <episode|boundary|procedure>] [--tag <tag>]...';
const runCli = (home, args) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', cli, ...args, '--home', home], { cwd: home, encoding: 'utf8', timeout: 60_000 });
const hitIds = (text) => text.split('\n').filter((l) => /^m_[A-Z0-9]+ · /.test(l)).map((l) => l.split(' · ')[0]);

function setup(t) {
  const opened = openTestStore(t);
  const fields = { ...workspaceFields(opened.scopes), trustSource: 'tool', status: 'active' };
  const ep1 = opened.store.write({ ...fields, class: 'episode', title: 'episode cache note', body: 'rollout cache warmup is calm.', tags: ['deploy', 'cache'], evidence: { quote: 'q1' } }).entry;
  const boundary = opened.store.write({ ...fields, class: 'boundary', title: 'boundary deploy rule', body: 'rollout must wait for backup.', tags: ['deploy'], whenCondition: 'before rollout', strength: 'hard', evidence: { quote: 'q2' } }).entry;
  const defs = [];
  const ctx = { get: (name) => (name === 'commands' ? { register: (def) => { defs.push(def); return () => {}; } } : undefined) };
  const dispose = registerCommands(ctx, { store: opened.store, paths: opened.paths, config: (key) => DEFAULTS[key], log: undefined });
  const def = defs.find((d) => d.name === 'loci');
  const agent = { session: { id: 'r143-agent', header: { cwd: opened.home } } };
  const slash = async (rawInput) => def.handler({ rawInput, agent });
  return { ...opened, ep1, boundary, slash, dispose };
}

test('CLI search refuses unknown --options (typos no longer get skipped or searched as words) with exit 2 + the usage line, while its real options still work', (t) => {
  const h = setup(t);
  try {
    // known options still work together: --json --all --class --tag
    const ok = runCli(h.home, ['search', 'rollout', '--json', '--all', '--class', 'boundary', '--tag', 'deploy']);
    assert.equal(ok.status, 0, ok.stderr);
    const payload = JSON.parse(ok.stdout);
    assert.deepEqual(payload.hits.map((hit) => hit.id), [h.boundary.id], 'known filters still narrow the hits');
    assert.equal(payload.total, 1);
    // --as-of is still accepted next to a filter
    const dated = runCli(h.home, ['search', 'rollout', '--as-of', '2099-01-01', '--class', 'boundary', '--json']);
    assert.equal(dated.status, 0, dated.stderr);
    assert.deepEqual(JSON.parse(dated.stdout).hits.map((hit) => hit.id), [h.boundary.id]);
    // --all alone still widens the scope without being mistaken for an unknown option
    const all = runCli(h.home, ['search', 'rollout', '--all']);
    assert.equal(all.status, 0, all.stderr);
    assert.ok(all.stdout.split('\n')[0].includes(' · all scopes'));

    const bogusTokens = ['--bogus', '--clas', '--tagx', '--unknown=1', '--', '--home=/tmp/elsewhere', '--all=true'];
    for (const token of bogusTokens) {
      const args = token === '--clas' ? ['search', 'rollout', '--clas', 'boundary'] : token === '--tagx' ? ['search', 'rollout', '--tagx', 'deploy'] : token === '--home=/tmp/elsewhere' ? ['search', 'rollout', '--home=/tmp/elsewhere'] : ['search', 'rollout', token];
      const run = runCli(h.home, args);
      assert.equal(run.status, 2, `${args.join(' ')} → exit 2; stderr: ${run.stderr}`);
      assert.equal(run.stdout.trim(), '', `${args.join(' ')} prints nothing on stdout (the value is not searched as ordinary words)`);
      const lines = run.stderr.trim().split(/\r?\n/);
      assert.equal(lines[0], `search: unknown option ${token}`, `${args.join(' ')} names the unknown option: ${run.stderr}`);
      assert.equal(lines[1], CLI_USAGE, `${args.join(' ')} prints the usage line second`);
    }
    // a token that merely contains dashes inside is still a query word, not an option
    const hyphen = runCli(h.home, ['search', 'utf-8', 'rollout']);
    assert.equal(hyphen.status, 0, hyphen.stderr);
    // help documents the refusal
    const help = runCli(h.home, ['help']);
    assert.equal(help.status, 0, help.stderr);
    assert.ok(help.stdout.includes('Unknown --options are'), 'help explains unknown-option refusal');
    assert.ok(help.stdout.includes('refused before searching (search: unknown option <token>, exit 2)'), 'help names the error and exit code');
  } finally { h.dispose(); }
});

test('host /loci search refuses unknown --options (kind error: problem line + usage) instead of folding them into the query; known options and existing refusals unchanged', async (t) => {
  const h = setup(t);
  try {
    const ok = await h.slash('search rollout --class=boundary --tag deploy');
    assert.equal(ok.kind, 'success', ok.text);
    assert.equal(ok.text.split('\n')[0], 'total=1 returned=1 hasMore=false · class boundary · tags deploy');
    assert.deepEqual(hitIds(ok.text), [h.boundary.id]);

    const cases = [
      ['search rollout --bogus', '--bogus'],
      ['search rollout --clas boundary', '--clas'],
      ['search rollout --classx=boundary', '--classx=boundary'],
      ['search --bogus rollout', '--bogus'],
      ['search rollout --', '--'],
    ];
    for (const [input, token] of cases) {
      const r = await h.slash(input);
      assert.equal(r.kind, 'error', `${input} → error; got ${r.kind}: ${r.text}`);
      assert.equal(r.text, `search: unknown option ${token}\n${SLASH_USAGE}`, `${input} message`);
    }
    // existing refusals keep their own message (a recognised option is never reported as unknown)
    const emptyTag = await h.slash('search rollout --tag --class boundary');
    assert.equal(emptyTag.kind, 'error');
    assert.equal(emptyTag.text, `search: --tag needs a non-empty tag name\n${SLASH_USAGE}`);
    const badClass = await h.slash('search rollout --class bogus');
    assert.equal(badClass.text, `search: unknown class "bogus" (expected episode, boundary or procedure)\n${SLASH_USAGE}`);
  } finally { h.dispose(); }
});

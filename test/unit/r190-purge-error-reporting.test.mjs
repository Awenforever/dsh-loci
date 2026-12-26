import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 190 (8.6.140) — `dsh-loci purge` failure reporting.
 *
 * Observed on the 8.6.139 source (probe-purge-errors-r190.mjs, seeded throwaway home + DSH_HOME):
 *  - every refused purge escaped as an uncaught store error: stderr began with a `file:///…/store.js:1760` source
 *    line and stack trace, stdout stayed empty, exit 1 — even with `--json`. `purge --id X --confirm wrong --json`
 *    was not JSON at all. (The store checks hard-delete permission first, so a wrong --confirm without
 *    --allow-hard-delete reports `hard delete is disabled…`; with --allow-hard-delete it reports
 *    `purge requires confirm: "<id>"`.)
 *  - the success paths were already fine: plain `purged <id>\n`; `--json` `{id, mode:'purge', deleted:true}`.
 * Fix (scripts/cli.mjs case 'purge' only): wrap the forget call in try/catch the way archive / restore /
 * release-quarantine already do — exit 1; with --json print `{error, action:'purge'}` on stdout; without it print one
 * line `purge failed: <message>` on stderr. The success paths are untouched; the store and the hard-delete gate are
 * untouched (no refusal deletes anything).
 */
const CLI = fileURLToPath(new URL('../../scripts/cli.mjs', import.meta.url));
const DISABLED = 'hard delete is disabled; set allowHardDelete:true to permit it';
function setup(t) {
  const h = openTestStore(t);
  const fields = workspaceFields(h.scopes);
  const write = (title) =>
    h.store.write({ ...fields, class: 'boundary', trustSource: 'user', status: 'active', title, body: 'Remove nothing without an absolute path assertion.' }).entry;
  const run = (...args) => {
    const r = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args, '--home', h.home], {
      encoding: 'utf8',
      env: { ...process.env, DSH_HOME: h.home },
      timeout: 30_000,
    });
    return { status: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
  };
  return { h, write, run };
}

test('purge refusals exit 1 with one clean line (plain) or {error, action} JSON (--json) — never a stack trace — and delete nothing', (t) => {
  const { h, write, run } = setup(t);
  const a = write('r190 purge refusal target');
  const id = a.id;

  // 1. default config forbids hard delete, regardless of the confirm value
  for (const extra of [[], ['--json']]) {
    const r = run('purge', '--id', id, '--confirm', 'm_wrong', ...extra);
    assert.equal(r.status, 1);
    if (extra.length === 0) {
      assert.equal(r.stdout, '');
      assert.equal(r.stderr, `purge failed: ${DISABLED}\n`);
    } else {
      assert.equal(r.stderr, '');
      assert.ok(!r.stderr.includes('at ') && !r.stdout.includes('file:///'), 'no stack trace / source line');
      assert.deepEqual(JSON.parse(r.stdout), { error: DISABLED, action: 'purge' });
    }
  }
  // 2. missing id
  {
    const plain = run('purge', '--id', 'm_does_not_exist', '--confirm', 'm_does_not_exist');
    assert.equal(plain.status, 1);
    assert.equal(plain.stdout, '');
    assert.equal(plain.stderr, 'purge failed: memory not found: m_does_not_exist\n');
    const j = run('purge', '--id', 'm_does_not_exist', '--confirm', 'm_does_not_exist', '--json');
    assert.equal(j.status, 1);
    assert.equal(j.stderr, '');
    assert.deepEqual(JSON.parse(j.stdout), { error: 'memory not found: m_does_not_exist', action: 'purge' });
  }
  // 3. --allow-hard-delete opens the gate, then a --confirm that does not repeat the id is refused cleanly
  {
    const plain = run('purge', '--id', id, '--confirm', 'm_wrong', '--allow-hard-delete');
    assert.equal(plain.status, 1);
    assert.equal(plain.stdout, '');
    assert.equal(plain.stderr, `purge failed: purge requires confirm: "${id}"\n`);
    const j = run('purge', '--id', id, '--confirm', 'm_wrong', '--allow-hard-delete', '--json');
    assert.equal(j.status, 1);
    assert.equal(j.stderr, '');
    assert.deepEqual(JSON.parse(j.stdout), { error: `purge requires confirm: "${id}"`, action: 'purge' });
  }
  // 4. no refusal deleted or altered the entry
  const still = h.store.get(id).entry;
  assert.equal(still.title, 'r190 purge refusal target');
  assert.equal(still.status, 'active');
  // Argument refusals still keep their r155 contract (exit 2, stdout empty, usage on stderr).
  const typo = run('purge', '--id', id, '--confirm', id, '--allow-hard-delet');
  assert.equal(typo.status, 2);
  assert.equal(typo.stdout, '');
  assert.ok(typo.stderr.startsWith('purge: unexpected argument --allow-hard-delet\n'));
  assert.equal(h.store.get(id).entry.status, 'active');
});

test('successful purge output is unchanged: plain "purged <id>" and --json {id, mode, deleted:true}', (t) => {
  const { h, write, run } = setup(t);
  const a = write('r190 purge plain success');
  const b = write('r190 purge json success');
  const plain = run('purge', '--id', a.id, '--confirm', a.id, '--allow-hard-delete');
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(plain.stderr, '');
  assert.equal(plain.stdout, `purged ${a.id}\n`);
  assert.throws(() => h.store.get(a.id));
  const j = run('purge', '--id', b.id, '--confirm', b.id, '--allow-hard-delete', '--json');
  assert.equal(j.status, 0, j.stderr);
  assert.equal(j.stderr, '');
  assert.deepEqual(JSON.parse(j.stdout), { id: b.id, mode: 'purge', deleted: true });
  assert.throws(() => h.store.get(b.id));
  assert.throws(() => h.store.get(a.id));
});

import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { effectiveConfig } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { fakeExec, openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 255 (8.6.202) — `loci_graduate` is an id-addressed write and must respect the session read set.
 *
 * `scope-semantics.test.mjs` already says every id-addressed write op respects the read set, not just get/forget, and
 * `loci_revise`/`loci_get` call `assertInScope`. `loci_graduate` was added later with `execute: async (args)`, never
 * resolved the execution context and never checked the entry's scope, so a session that could not read an entry could
 * still append a graduation proposal to its lineage and read back its hit span (sessions/workspaces) by id.
 */
test('loci_graduate refuses an id outside this session scope and writes no proposal', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  const foreign = store.write({
    ...workspaceFields(scopes),
    class: 'boundary',
    trustSource: 'user',
    title: '另一个项目的约定',
    body: '不该被本会话提议提升。',
    constraint: '只在另一个项目生效',
    evidence: { quote: 'q' },
  });
  const tools = createTools({ store, config: () => effectiveConfig({}), log: undefined });
  const graduate = tools.find((tool) => tool.name === 'loci_graduate');

  const elsewhere = mkdtempSync(join(tmpdir(), 'loci-foreign-graduate-'));
  t.after(() => rmSync(elsewhere, { recursive: true, force: true }));
  assert.notEqual(elsewhere, home);
  const foreignExec = fakeExec('session-other', elsewhere);

  const before = store.get(foreign.entry.id).entry;
  const beforeProposals = before.lineage?.proposals ?? [];
  assert.equal(beforeProposals.length, 0, 'fixture starts with no proposal');

  await assert.rejects(
    () =>
      graduate.execute(
        { id: foreign.entry.id, text: '- 这个项目的规则', why: '跨会话命中' },
        foreignExec,
      ),
    /not in this session's scope/,
    'a foreign id must not be graduated from another workspace',
  );

  const after = store.get(foreign.entry.id).entry;
  const afterProposals = after.lineage?.proposals ?? [];
  assert.equal(afterProposals.length, 0, 'a refused graduation must not touch the foreign entry lineage');
  assert.deepEqual(after.lineage, before.lineage, 'the whole lineage stays unchanged after refusal');

  // A session that does read the entry still proposes normally.
  const localExec = fakeExec('session-local', home);
  const result = await graduate.execute(
    { id: foreign.entry.id, text: '- 这个项目的规则', why: '跨会话命中' },
    localExec,
  );
  assert.equal(result.proposal.state, 'proposed');
  assert.equal(store.get(foreign.entry.id).entry.lineage.proposals.length, 1);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

test('recall renders a stored verifyCmd explicitly as "not run yet", never as if it had passed', async (t) => {
  const { store, scopes, home } = openTestStore(t);
  store.write({
    ...workspaceFields(scopes),
    class: 'procedure',
    trustSource: 'tool',
    title: 'verify-not-run label procedure',
    body: 'A test procedure used only to check the rendered verify label.',
    goal: 'prove the label says not run yet',
    outcomeKey: 'the rendered line says not run yet',
    steps: ['one step'],
    verifyCmd: 'node --check example.js',
    evidence: { quote: 'observed end-to-end' },
    status: 'active',
  });
  const defs = createTools({ store, config: (key) => DEFAULTS[key], log: undefined });
  const recall = defs.find((definition) => definition.name === 'loci_recall');
  const exec = { agent: { session: { id: 'session-not-run-label', header: { cwd: home } } }, signal: { aborted: false } };
  const value = await recall.execute({ query: 'verify-not-run label procedure' }, exec);
  const text = recall.output.render({}, value).map((block) => block.text).join('\n');
  assert.match(text, /verify \(not run yet\): node --check example\.js/);
  assert.doesNotMatch(text, /^\s+verify: node --check/m, 'the bare old label must not be rendered for an unexecuted command');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { openTestStore } from '../helpers.mjs';
import { search } from '../../src/host/store/search.js';

/**
 * A search hit must say which class it belongs to.
 *
 * The panel groups results by class, and a hit that cannot be classified lands under "Other" with no chip. The field was in the hit object
 * but the SQL never selected it, so it arrived as null on every row — a bug two layers apart from the symptom.
 */

const base = (fields, extra) => ({
  ...fields,
  trustSource: 'user',
  body: 'body text mentioning the word target',
  evidence: 'body text mentioning the word target',
  ...extra,
});

test('a search hit carries its class, from the row the query selected', async (t) => {
  const p = openTestStore(t);
  const fields = { scope: 'workspace', scopeKey: p.scopes.workspace, scopeLabel: p.scopes.labels.workspace };

  p.store.write(base(fields, { class: 'boundary', title: 'a boundary about target' }));
  p.store.write(base(fields, { class: 'episode', title: 'an episode about target' }));

  const result = await search(p.store, {
    query: 'target',
    scopeKeys: [p.scopes.workspace],
    statuses: ['active'],
    limit: 10,
    detail: 'snippet',
  });

  assert.ok(result.hits.length >= 2, 'both memories match');
  for (const hit of result.hits) {
    assert.ok(hit.class === 'boundary' || hit.class === 'episode', `hit ${hit.id} carries a real class, got ${String(hit.class)}`);
  }
  const classes = new Set(result.hits.map((hit) => hit.class));
  assert.equal(classes.size, 2, 'both classes are represented, so the panel can group them');
});

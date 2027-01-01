import assert from 'node:assert/strict';
import { test } from 'node:test';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 306 (8.6.251) — the entity channel's hub ceiling counts live linked entries, not entity.link_count.
 *
 * The search entity channel skips an entity "linked to more than 5% of the store" (minimum 50) before joining its
 * links. It compared `entity.link_count` with a denominator of memory_head rows, but link_count is the number of
 * memory_entity rows: every revision adds one and purge deleted the rows without adjusting the counter. Observed
 * before the fix (temporary Store probe): one entry whose only match for "omegaalias" was its entity
 * (entities:[{name:'omegaalias', kind:'project'}], title/body without the word) was found by search through the
 * entity channel while fresh (link_count 1, links 1, heads 1). After 55 wording updates the same entry was still the
 * only entry (1 head, 56 revisions) but entity.link_count was 56 and links 56, so search("omegaalias") returned
 * total 0 (channels []). After forget({mode:'purge'}) memory_entity had 0 rows and memory 0 rows, yet entity.link_count
 * stayed 56; writing a new entry with the same entity gave link_count 57 with 1 link row and 1 head, and
 * search("omegaalias") still returned total 0.
 *
 * Fix (comments note 8.6.251 / round 306): entityCandidates counts the entity's links to currently live/injectable
 * entries (memory_head.status = 'active', not deleted/archived, event-time interval covers now, not quarantined) and
 * uses that count for both the ceiling and the ASC order. The purge branch of forget() recomputes entity.link_count
 * for every entity whose memory_entity rows it removed, so the stored counter again equals the remaining link rows.
 */
const entityRow = (store, norm) => store.db.prepare('SELECT id, link_count FROM entity WHERE norm_name = ?').get(norm);
const linkRows = (store, norm) =>
  Number(
    store.db
      .prepare('SELECT COUNT(*) AS n FROM memory_entity me JOIN entity e ON e.id = me.entity_id WHERE e.norm_name = ?')
      .get(norm)?.n ?? 0,
  );

test('r306: an entity entry stays searchable through the entity channel after many revisions of the same entry', async (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const fields = workspaceFields(scopes);
  const entry = store.write({
    ...fields,
    class: 'episode',
    trustSource: 'tool',
    status: 'active',
    title: 'r306 entity entry',
    body: 'r306 body without the alias token',
    entities: [{ name: 'omegaalias', kind: 'project' }],
  }).entry;
  const fresh = await search(store, { query: 'omegaalias', scopeKeys: [fields.scopeKey], limit: 10 });
  assert.equal(fresh.total, 1, 'the entity channel finds the entry while fresh');
  assert.ok(fresh.hits[0].channels.includes('entity'), 'the hit comes from the entity channel');

  for (let i = 0; i < 55; i += 1) {
    store.update(entry.id, { body: `r306 body without the alias token revision ${i + 1}`, change: 'wording', expectedRevision: i + 1 });
  }
  assert.equal(Number(store.db.prepare("SELECT COUNT(*) AS n FROM memory_head WHERE status = 'active'").get().n), 1, 'still one live entry');
  assert.equal(entityRow(store, 'omegaalias').link_count, 56, 'link_count still counts the revision link rows');
  assert.equal(linkRows(store, 'omegaalias'), 56);

  const after = await search(store, { query: 'omegaalias', scopeKeys: [fields.scopeKey], limit: 10 });
  assert.equal(after.total, 1, 'one entry with 56 historical links is not a category: the entity channel still finds it');
  assert.ok(after.hits[0].channels.includes('entity'));
});

test('r306: purge recomputes entity.link_count and a re-written entry with the same entity is searchable', async (t) => {
  const { store, scopes } = openTestStore(t, { allowHardDelete: true });
  const fields = workspaceFields(scopes);
  const entry = store.write({
    ...fields,
    class: 'episode',
    trustSource: 'tool',
    status: 'active',
    title: 'r306 purge entity entry',
    body: 'r306 body without the alias token',
    entities: [{ name: 'omegaone', kind: 'project' }, { name: 'omegatwo', kind: 'project' }],
  }).entry;
  store.update(entry.id, { body: 'r306 revised body without the alias token', change: 'wording', expectedRevision: 1 });
  assert.equal(entityRow(store, 'omegaone').link_count, 2, 'two revisions link the entity twice');
  assert.equal(linkRows(store, 'omegaone'), 2);

  store.forget(entry.id, { mode: 'purge', confirm: entry.id, actor: 'panel' });
  assert.equal(linkRows(store, 'omegaone'), 0, 'purge removes the link rows');
  assert.equal(linkRows(store, 'omegatwo'), 0);
  assert.equal(entityRow(store, 'omegaone').link_count, 0, 'purge recomputes link_count instead of leaving the old count');
  assert.equal(entityRow(store, 'omegatwo').link_count, 0);

  const reborn = store.write({
    ...fields,
    class: 'episode',
    trustSource: 'tool',
    status: 'active',
    title: 'r306 reborn entity entry',
    body: 'r306 reborn body without the alias token',
    entities: [{ name: 'omegaone', kind: 'project' }],
  }).entry;
  assert.equal(entityRow(store, 'omegaone').link_count, 1, 'the counter follows the one new link');
  const found = await search(store, { query: 'omegaone', scopeKeys: [fields.scopeKey], limit: 10 });
  assert.equal(found.total, 1, 'the new entry is found through the entity channel');
  assert.equal(found.hits[0].id, reborn.id);
  assert.ok(found.hits[0].channels.includes('entity'));
});

test('r306: the hub ceiling still skips an entity linked to more live entries than the allowance allows', async (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const written = [];
  for (let i = 0; i < 51; i += 1) {
    written.push(
      store.write({
        ...fields,
        class: 'episode',
        trustSource: 'tool',
        status: 'active',
        title: `r306 hub entry ${i}`,
        body: `r306 hub body ${i} without the alias token`,
        entities: [{ name: 'omegahub', kind: 'project' }],
      }).entry,
    );
  }
  const hub = await search(store, { query: 'omegahub', scopeKeys: [fields.scopeKey], limit: 50 });
  assert.equal(hub.total, 0, '51 live links exceed the 50-link allowance (total heads 51 -> max(50, ceil(2.55)) = 50)');

  store.archive(written[0].id, true, { actor: 'panel' });
  const relaxed = await search(store, { query: 'omegahub', scopeKeys: [fields.scopeKey], limit: 50 });
  assert.equal(relaxed.total, 50, 'archiving one linked entry drops the live count to 50 and the entity is usable again');
  assert.ok(relaxed.hits.every((hit) => hit.channels.includes('entity')));
});

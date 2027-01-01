import assert from 'node:assert/strict';
import { cpSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { exportMarkdown, importMarkdown, toMarkdown } from '../../src/host/store/export.js';
import { search } from '../../src/host/store/search.js';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 291 (8.6.236) — the Markdown projection writes `valid_from` / `valid_to`, but the importer never read them.
 *
 * Observed on the 8.6.235 source (throwaway mkdtemp stores, real Store.write/exportMarkdown/importMarkdown): a store
 * holding a future-valid entry (validFrom = now-5d, validTo = now+1h), an expired entry (validFrom = now-5d, validTo =
 * now-1h) and an open entry (validFrom = now-5d, validTo = null) exported 3 documents; importing them into a fresh
 * store returned imported 3 / skipped 0 / errors [] and every row got valid_from = the import instant and valid_to =
 * null. The expired entry came back live (`list({live:true})` total 3) and the future-valid entry never expires.
 *
 * The fix reads both fields in importMarkdown, validates a present value as a finite number (missing / null keeps the
 * legacy default) and passes them through writeMany (which already stores validFrom / validTo).
 */
function docsFor(store, scopeKey) {
  return store.db.prepare('SELECT title, valid_from, valid_to FROM memory ORDER BY title').all();
}

test('r291: export -> import preserves validFrom/validTo; an expired entry stays expired and a future-valid entry keeps its end', async (t) => {
  const p1 = openTestStore(t);
  const p2 = openTestStore(t);
  const base = { ...workspaceFields(p1.scopes), class: 'episode', trustSource: 'user', status: 'active' };
  const now = Date.now();
  const past = now - 5 * 86_400_000;
  const futureEnd = now + 3_600_000;
  const pastEnd = now - 3_600_000;
  const future = p1.store.write({ ...base, title: 'r291 future valid export', body: 'future export body alpha', evidence: { quote: 'probe' }, validFrom: past, validTo: futureEnd }).entry;
  const expired = p1.store.write({ ...base, title: 'r291 expired export', body: 'expired export body beta', evidence: { quote: 'probe' }, validFrom: past, validTo: pastEnd }).entry;
  const open = p1.store.write({ ...base, title: 'r291 open export', body: 'open export body gamma', evidence: { quote: 'probe' }, validFrom: past }).entry;

  const futureDoc = toMarkdown(future);
  assert.ok(futureDoc.includes(`valid_from: ${past}`), 'the exported document carries valid_from');
  assert.ok(futureDoc.includes(`valid_to: ${futureEnd}`), 'the exported document carries valid_to');
  const exported = exportMarkdown(p1.store, p1.paths);
  assert.equal(exported.files, 3, 'three projection documents were written');
  cpSync(p1.paths.markdown, p2.paths.markdown, { recursive: true });

  const imported = importMarkdown(p2.store, p2.paths);
  assert.deepEqual(imported, { imported: 3, skipped: 0, errors: [] });

  const rows = Object.fromEntries(docsFor(p2.store).map((row) => [row.title, row]));
  assert.equal(rows['r291 future valid export'].valid_from, past, 'valid_from survives the round trip');
  assert.equal(rows['r291 future valid export'].valid_to, futureEnd, 'a future valid_to survives the round trip');
  assert.equal(rows['r291 expired export'].valid_from, past);
  assert.equal(rows['r291 expired export'].valid_to, pastEnd, 'an expired valid_to survives the round trip');
  assert.equal(rows['r291 open export'].valid_from, past);
  assert.equal(rows['r291 open export'].valid_to, null, 'an open-ended entry stays open-ended');

  // The imported expired entry must not be resurrected as live; the future-valid and open entries are live.
  const live = p2.store.list({ scopeKeys: p2.store.allScopeKeys(), live: true, limit: 50 });
  assert.equal(live.total, 2, 'the expired entry is not live after import');
  assert.deepEqual(live.items.map((item) => item.title).sort(), ['r291 future valid export', 'r291 open export']);
  const listed = await search(p2.store, { query: '', scopeKeys: p2.store.allScopeKeys(), limit: 50, detail: 'snippet' });
  assert.equal(listed.total, 2);
  assert.equal(listed.hits.some((hit) => hit.title === 'r291 expired export'), false);
  assert.ok(future.id && expired.id && open.id);
});

test('r291: malformed valid_from/valid_to refuse only that document, null stays open-ended and legacy documents keep the default', (t) => {
  const p = openTestStore(t);
  const dir = join(p.paths.markdown, 'workspace', 'episode');
  mkdirSync(dir, { recursive: true });
  const doc = (name, lines) =>
    ['---', 'format: 2', `id: "${name}"`, 'scope: "workspace"', 'scope_key: "workspace:r291import"', `title: "${name}"`, 'status: "active"', 'class: "episode"', ...lines, '---', '', `body of ${name}`, ''].join('\n');
  writeFileSync(join(dir, 'm_r291_badfrom.md'), doc('r291 bad valid_from', ['valid_from: "soon"', 'valid_to: null']), 'utf8');
  writeFileSync(join(dir, 'm_r291_badto.md'), doc('r291 bad valid_to', ['valid_from: 1700000000000', 'valid_to: true']), 'utf8');
  writeFileSync(join(dir, 'm_r291_explicit.md'), doc('r291 explicit interval', ['valid_from: 1700000000000', 'valid_to: null']), 'utf8');
  writeFileSync(join(dir, 'm_r291_legacy.md'), doc('r291 legacy no interval', []), 'utf8');

  const before = Date.now();
  const imported = importMarkdown(p.store, p.paths);
  const after = Date.now();
  assert.equal(imported.imported, 2, 'the two valid documents import');
  assert.equal(imported.skipped, 2, 'the two malformed documents are refused individually');
  assert.equal(imported.errors.length, 2);
  const messages = imported.errors.map((error) => error.error).sort();
  assert.deepEqual(messages, ['valid_from must be a finite number', 'valid_to must be a finite number']);

  const rows = Object.fromEntries(docsFor(p.store).map((row) => [row.title, row]));
  assert.equal(rows['r291 explicit interval'].valid_from, 1700000000000);
  assert.equal(rows['r291 explicit interval'].valid_to, null);
  const legacy = rows['r291 legacy no interval'];
  assert.ok(legacy !== undefined, 'a document without interval fields still imports');
  assert.ok(legacy.valid_from >= before && legacy.valid_from <= after, 'missing valid_from keeps the legacy import-time default');
  assert.equal(legacy.valid_to, null, 'missing valid_to keeps the legacy open-ended default');
  assert.equal(rows['r291 bad valid_from'], undefined);
  assert.equal(rows['r291 bad valid_to'], undefined);
});

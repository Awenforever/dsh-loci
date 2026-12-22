import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { openTestStore, workspaceFields } from '../helpers.mjs';

/**
 * Round 90 (8.6.48) — Store.update no longer erases fields the caller did not mention, and the evidence it stores is
 * the prepared evidence.
 *
 * Found while building the R89-F1 export test: `store.update(id, { class: 'procedure' })` or even `{ title: 'new' }`
 * left the new revision with `body: ""` (and inherited only title/tags/entities into prepareForStorage), contradicting
 * update()'s own rule that an edit which does not mention a field means "leave it". A follow-up probe also showed that
 * an evidence quote supplied through update() was stored RAW while the row was flagged secret-redacted and the audit
 * counted a redaction: the row override at the evidence key wrote the caller's object instead of the prepared one.
 */
const TOKEN = 'sk-ant-' + 'A'.repeat(40);

function auditRecords(root) {
  return readFileSync(join(root, 'audit.jsonl'), 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line));
}

test('R90: Store.update keeps omitted fields — a title-only edit preserves body, evidence, tags, entities and the episode/procedure/boundary shape; an explicit empty body still clears it', (t) => {
  const { store, scopes } = openTestStore(t);
  const fields = workspaceFields(scopes);

  const episode = store.write({ ...fields, class: 'episode', title: 'R90 episode original', body: 'R90 original body with evidence.', evidence: { quote: 'operator said keep me', ref: 'docs/spec.md:12' }, tags: ['alpha'], entities: ['thing'], whenCondition: 'when r90 tests run', attempt: 'tried one', outcome: 'observed one', next: 'do two' }).entry;
  const e1 = store.update(episode.id, { title: 'R90 episode renamed' }).entry;
  assert.equal(e1.revision, 2);
  assert.equal(e1.title, 'R90 episode renamed');
  assert.equal(e1.body, 'R90 original body with evidence.', 'a title-only update must not erase the body');
  assert.equal(e1.evidence.quote, 'operator said keep me');
  assert.equal(e1.evidence.ref, 'docs/spec.md:12');
  assert.deepEqual(e1.tags, ['alpha']);
  assert.deepEqual(e1.entities.map((entity) => entity.name), ['thing']);
  assert.equal(e1.whenCondition, 'when r90 tests run');
  assert.equal(e1.attempt, 'tried one');
  assert.equal(e1.outcome, 'observed one');
  assert.equal(e1.next, 'do two');
  const history = store.get(episode.id, { includeHistory: true }).history;
  assert.equal(history.length, 2);
  assert.equal(history.find((h) => h.revision === 1).title, 'R90 episode original', 'the old revision keeps its title');
  assert.equal(store.db.prepare('SELECT body FROM memory WHERE id = ? AND revision = 1').get(episode.id).body, 'R90 original body with evidence.', 'the old revision keeps its text');
  // Saying so explicitly can still empty the body, and the title stays.
  const e2 = store.update(episode.id, { body: '' }).entry;
  assert.equal(e2.revision, 3);
  assert.equal(e2.body, '');
  assert.equal(e2.title, 'R90 episode renamed');
  // And an omitted body after that inherits the stored empty body rather than reviving an old one.
  const e3 = store.update(episode.id, { title: 'R90 episode renamed again' }).entry;
  assert.equal(e3.body, '');
  assert.equal(e3.title, 'R90 episode renamed again');

  const proc = store.write({ ...fields, class: 'procedure', title: 'R90 procedure original', body: 'R90 procedure body', goal: 'ship it', outcomeKey: 'shipped', steps: ['one', 'two'], verifyCmd: 'node --version', whenCondition: 'when releasing r90' }).entry;
  const p1 = store.update(proc.id, { title: 'R90 procedure renamed' }).entry;
  assert.equal(p1.body, 'R90 procedure body', 'a title-only update must not erase a procedure body');
  assert.equal(p1.goal, 'ship it');
  assert.equal(p1.outcomeKey, 'shipped');
  assert.deepEqual(p1.steps, ['one', 'two']);
  assert.equal(p1.verifyCmd, 'node --version');
  assert.equal(p1.whenCondition, 'when releasing r90');

  const boundary = store.write({ ...fields, class: 'boundary', title: 'R90 boundary original', body: 'R90 boundary body', whenCondition: 'must keep boundary constraint', strength: 'soft', exceptions: ['r90 waiver'] }).entry;
  const b1 = store.update(boundary.id, { title: 'R90 boundary renamed' }).entry;
  assert.equal(b1.body, 'R90 boundary body', 'a title-only update must not erase a boundary body');
  assert.equal(b1.whenCondition, 'must keep boundary constraint');
  assert.equal(b1.strength, 'soft');
  assert.deepEqual(b1.exceptions, ['r90 waiver']);
});

test('R90: evidence supplied through Store.update is stored prepared — redacted under redact with flags and audit count, refused under reject with nothing written or audited; legacy raw evidence is healed by the next ordinary update', (t) => {
  const { store, scopes, root } = openTestStore(t);
  const fields = workspaceFields(scopes);
  const entry = store.write({ ...fields, class: 'episode', title: 'R90 evidence update', body: 'clean body', evidence: { quote: 'clean quote', ref: 'docs/a.md:1' } }).entry;
  const e2 = store.update(entry.id, { body: 'updated body', evidence: { quote: `token ${TOKEN} here`, ref: 'docs/b.md:2' } }).entry;
  assert.equal(e2.revision, 2);
  assert.equal(e2.body, 'updated body');
  assert.ok(e2.evidence.quote.includes('[REDACTED'), 'the stored quote is redacted');
  assert.equal(e2.evidence.quote.includes(TOKEN), false, 'the raw secret never reaches the entry');
  assert.deepEqual(e2.evidence.redacted, ['openai-key']);
  assert.equal(e2.evidence.ref, 'docs/b.md:2');
  assert.ok(e2.flags.includes('secret-redacted'));
  const raw = store.db.prepare('SELECT evidence, flags FROM memory WHERE id = ? AND revision = ?').get(entry.id, 2);
  assert.equal(raw.evidence.includes(TOKEN), false, 'the raw secret is not in the stored column');
  assert.ok(raw.evidence.includes('[REDACTED'));
  const writeRecords = auditRecords(root).filter((line) => line.event === 'write' && line.id === entry.id && line.rev === 2);
  assert.equal(writeRecords.length, 1);
  assert.ok(writeRecords[0].redactions >= 1, 'the audit line counts the redaction that happened');
  assert.ok(writeRecords[0].flags.includes('secret-redacted'));

  // A substantive claim edit with supplied secret evidence is prepared too.
  const e3 = store.update(entry.id, { change: 'claim', title: 'R90 evidence update revised', body: 'a revised claim', evidence: { quote: `new token ${TOKEN}`, ref: 'docs/c.md:3' } }).entry;
  assert.equal(e3.revision, 3);
  assert.equal(e3.evidence.quote.includes(TOKEN), false);
  assert.ok(e3.evidence.quote.includes('[REDACTED'));
  assert.ok(e3.flags.includes('secret-redacted'));
  // A substantive edit without evidence stores {} — the old support is not hung on the new claim.
  const e4 = store.update(entry.id, { change: 'claim', title: 'R90 evidence update no evidence', body: 'another claim without evidence' }).entry;
  assert.equal(e4.revision, 4);
  assert.deepEqual(e4.evidence, {});
  assert.ok(e4.flags.includes('secret-redacted') === false);

  // Self-heal: a legacy row whose evidence column holds a raw secret (as the old override could store) is redacted by
  // the next ordinary update, because inherited evidence now passes through preparation as well.
  store.db.prepare('UPDATE memory SET evidence = ?, flags = ? WHERE id = ? AND revision = ?').run(JSON.stringify({ quote: `legacy raw ${TOKEN}`, ref: 'docs/legacy.md:9' }), '[]', entry.id, e4.revision);
  const healed = store.update(entry.id, { title: 'R90 evidence update healed' }).entry;
  assert.equal(healed.revision, 5);
  assert.equal(healed.evidence.quote.includes(TOKEN), false);
  assert.ok(healed.evidence.quote.includes('[REDACTED'));
  assert.equal(healed.evidence.ref, 'docs/legacy.md:9');
  assert.ok(healed.flags.includes('secret-redacted'));
  assert.ok(healed.body.includes('another claim without evidence'), 'the title-only heal keeps the body too');

  // Reject policy: a secret in the supplied evidence refuses the whole update before anything is written or audited.
  const r = openTestStore(t, { secretPolicy: 'reject' });
  const rf = workspaceFields(r.scopes);
  const re = r.store.write({ ...rf, class: 'episode', title: 'R90 reject update', body: 'clean reject body', evidence: { quote: 'clean reject quote' } }).entry;
  const auditsBefore = auditRecords(r.root).length;
  assert.throws(
    () => r.store.update(re.id, { title: 'R90 reject update changed', body: 'clean proposed body', evidence: { quote: `token ${TOKEN}` } }),
    (error) => error.code === 'MEMORY_REJECTED' && /high-confidence secret/.test(error.message),
  );
  const after = r.store.get(re.id).entry;
  assert.equal(after.revision, 1);
  assert.equal(after.title, 'R90 reject update');
  assert.equal(after.body, 'clean reject body');
  assert.equal(after.evidence.quote, 'clean reject quote');
  assert.equal(auditRecords(r.root).length, auditsBefore, 'a refused update writes nothing and audits nothing');
  // A clean update on the reject store still works and keeps the body when only the title is supplied.
  const ok = r.store.update(re.id, { title: 'R90 reject update renamed' }).entry;
  assert.equal(ok.revision, 2);
  assert.equal(ok.body, 'clean reject body');
  assert.equal(ok.evidence.quote, 'clean reject quote');
});

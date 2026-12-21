import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';

/**
 * The authority claim needs a guard, or it drifts the way every unguarded rule does.
 *
 * Section 20 of the architecture says ARCHITECTURE.md is the only authority and every other document carries a banner saying
 * so. That is a claim about the repository, and nothing was checking it: a new document could be added with no banner, or an
 * old one edited to sound authoritative again, and the suite would stay green.
 *
 * The failure this prevents is not dramatic. It is a reader in six months opening a file that reads like the design and
 * discovering afterwards that it described a product that no longer exists — which is exactly how the twenty-four documents
 * this section displaces came to mislead.
 */

const AUTHORITY = 'docs/ARCHITECTURE.md';
const EXEMPT = new Set(['ARCHITECTURE.md', 'GAP-AUDIT-2026-11-20.md']);

const docs = readdirSync('docs').filter((f) => f.endsWith('.md'));
const read = (p) => readFileSync(p, 'utf8');

test('the architecture declares itself the authority', () => {
  const text = read(AUTHORITY);
  assert.match(text, /这份文件是唯一权威|本文是唯一权威|唯一权威/, 'the authority must say so in its own opening');
});

test('every other document points at the authority', () => {
  const missing = [];
  for (const name of docs) {
    if (EXEMPT.has(name)) continue;
    const text = read(`docs/${name}`);
    if (!text.includes(AUTHORITY)) missing.push(name);
  }
  assert.deepEqual(missing, [], `documents with no pointer to ${AUTHORITY}: ${missing.join(', ')}`);
});

test('every other document states its status', () => {
  // Four kinds of document live in `docs/`. The first two describe the design and must say whether they still do (superseded,
  // expired, partially valid). The third records measurements: it makes no design claim at all, so none of those statuses is
  // truthful for it, and forcing one would teach the next author to write a false banner. `测量记录` is that third kind.
  // The fourth is an unapproved proposal: `草案（未批准）` makes no authority claim and still points at the authority.
  const statuses = ['已被取代', '已过期', '仅部分内容仍然生效', '测量记录', '草案（未批准）'];
  const missing = [];
  for (const name of docs) {
    if (EXEMPT.has(name)) continue;
    const head = read(`docs/${name}`).split('\n').slice(0, 20).join('\n');
    if (!statuses.some((s) => head.includes(s))) missing.push(name);
  }
  assert.deepEqual(missing, [], `documents whose status is unstated: ${missing.join(', ')}`);
});

test('no other document claims authority for itself', () => {
  // "唯一权威" appearing together with its own filename would be a competing claim.
  const offenders = [];
  for (const name of docs) {
    if (EXEMPT.has(name)) continue;
    const text = read(`docs/${name}`);
    if (/本文件是唯一权威|this document is the authority/i.test(text)) offenders.push(name);
  }
  assert.deepEqual(offenders, [], `documents claiming authority: ${offenders.join(', ')}`);
});

test('the audit is labelled as a to-do list, not a second authority', () => {
  const text = read('docs/GAP-AUDIT-2026-11-20.md');
  assert.match(text, /不是权威|待办/, 'the audit must say it is not an authority');
});

test('the user guide HOW-TO-LOOK describes the current panel and CLI, not the retired approval / applies model', () => {
  const text = read('docs/HOW-TO-LOOK.md');
  // Current panel tabs (client.js tabs: Feed, Index, Search, Archive, Stats).
  for (const tab of ['Feed', 'Index', 'Search', 'Archive', 'Stats']) {
    assert.ok(text.includes(`**${tab}**`), `HOW-TO-LOOK names the ${tab} tab`);
  }
  // Current shipped CLI commands (scripts/cli.mjs is the only script shipped besides lab weights).
  for (const command of ['dsh-loci journal', 'dsh-loci doctor', 'dsh-loci review', 'dsh-loci procedure-tree']) {
    assert.ok(text.includes(command), `HOW-TO-LOOK names the ${command} command`);
  }
  for (const word of ['hit', 'μ', 'Release from quarantine', 'not run yet', 'docs/ARCHITECTURE.md']) {
    assert.ok(text.includes(word), `HOW-TO-LOOK keeps ${word}`);
  }
  // Retired statements that used to mislead: the applies: always/topic split, the Review approval tab, and scripts that
  // are neither shipped nor present. A guide that drifts back to them should fail here rather than in a user's hands.
  for (const retired of ['applies: always', 'applies: topic', 'scripts/journal.mjs', 'scripts/diag/readiness.mjs', '面板 → Review', '常驻']) {
    assert.equal(text.includes(retired), false, `HOW-TO-LOOK no longer contains the retired wording ${JSON.stringify(retired)}`);
  }
  // It is a user guide, not a competing authority: the status banner and the pointer to the authority must both be near the top.
  const head = text.split('\n').slice(0, 20).join('\n');
  assert.ok(head.includes('仅部分内容仍然生效'), 'status banner is in the first lines');
  assert.ok(head.includes('docs/ARCHITECTURE.md'), 'points at the single authority in the first lines');
});

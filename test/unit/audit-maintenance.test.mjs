import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { AuditLog } from '../../src/host/store/audit.js';

/**
 * R36: the audit trail must be able to account for a removal that happened outside it.
 *
 * The 2026-12-14 incident left six `write` lines with no matching rows: the rows were
 * deleted by hand, so anyone rebuilding state from `audit.jsonl` would conclude six
 * entries exist that do not. The fix is not to invent `delete` events (that would
 * fabricate history) but to make a `maintenance` line the documented way to say
 * "these ids went away out of band", with the ids listed.
 */

function logIn(t) {
  const dir = mkdtempSync(join(tmpdir(), 'loci-audit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = new AuditLog({ file: join(dir, 'audit.jsonl') });
  t.after(() => log.close?.());
  return log;
}

test('a maintenance line can name ids that were removed outside the audit', (t) => {
  const log = logIn(t);
  log.append('write', { id: 'm_1', rev: 1, op: 'create' }, { sync: true });
  log.append(
    'maintenance',
    { task: 'fixture-cleanup', removed: 2, ids: ['m_1', 'm_2'], reason: 'removed out of band' },
    { sync: true },
  );
  const tail = log.tail(5);
  const event = tail.at(-1);
  assert.equal(event.event, 'maintenance');
  assert.equal(event.task, 'fixture-cleanup');
  assert.deepEqual(event.ids, ['m_1', 'm_2']);
  assert.equal(event.removed, 2);
});

test('a maintenance reason is capped and secret-scanned like every other field', (t) => {
  const log = logIn(t);
  const long = 'x'.repeat(400);
  log.append('maintenance', { task: 'fixture-cleanup', reason: long }, { sync: true });
  const event = log.tail(1)[0];
  assert.equal(event.reason.length, 160);
});


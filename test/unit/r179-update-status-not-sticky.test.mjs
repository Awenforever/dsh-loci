import assert from 'node:assert/strict';
import { test } from 'node:test';
import { UpdateChecker } from '../../src/host/update.js';

/**
 * Round 179 (8.6.129) — UpdateChecker status: `unpublished` (a 404 for our own package) is a fact about
 * one answer, not a sticky latch.
 *
 * Observed on the 8.6.128 source (probe-update-status-r179.mjs, stub fetchImpl, no network):
 *   404 -> status "unpublished" (correct);
 *   then HTTP 500 -> status "unpublished" with error "registry HTTP 500" (wrong: should be "unavailable");
 *   then a thrown network error -> "unpublished" with error "ENOTFOUND" (wrong);
 *   then an unparseable JSON body -> "unpublished" with the SyntaxError message (wrong);
 *   a fresh thrown fetch still reported "unavailable".
 * Now every attempt starts with `unpublished = false`; only a 404 in that attempt sets it.
 */
const r404 = { ok: false, status: 404, json: async () => ({}) };
const r500 = { ok: false, status: 500, json: async () => ({}) };
const r200 = (version) => ({ ok: true, status: 200, json: async () => ({ version }) });

function checkerWith(responses, options = {}) {
  let calls = 0;
  const checker = new UpdateChecker({
    currentVersion: '8.6.128',
    ...options,
    fetchImpl: async () => {
      const next = responses[Math.min(calls, responses.length - 1)];
      calls += 1;
      if (next === 'throw') throw new Error('ENOTFOUND');
      if (next === 'timeout') throw new Error('The operation was aborted due to timeout');
      if (next === 'badjson') return { ok: true, status: 200, json: async () => { throw new SyntaxError('Unexpected token < in JSON'); } };
      return next;
    },
  });
  return { checker, calls: () => calls };
}

test('a 404 still reports unpublished, and repeating a 404 keeps reporting it', async () => {
  const { checker } = checkerWith([r404, r404]);
  const first = await checker.check();
  assert.equal(first.status, 'unpublished');
  assert.equal(first.latestVersion, null);
  assert.equal(first.updateAvailable, false);
  assert.equal(first.error, 'not published');
  const again = await checker.check({ force: true });
  assert.equal(again.status, 'unpublished');
});

test('after a 404, an HTTP error is a broken network — unavailable, not unpublished (and the old error is not carried over)', async () => {
  const { checker } = checkerWith([r404, r500, r500]);
  assert.equal((await checker.check()).status, 'unpublished');
  const second = await checker.check({ force: true });
  assert.equal(second.status, 'unavailable', 'HTTP 500 after a 404 must not claim the package is unpublished');
  assert.equal(second.latestVersion, null);
  assert.equal(second.updateAvailable, false);
  assert.equal(second.error, 'registry HTTP 500');
  assert.equal((await checker.check({ force: true })).status, 'unavailable');
});

test('after a 404, a thrown network error or timeout is unavailable, not unpublished', async () => {
  for (const failure of ['throw', 'timeout']) {
    const { checker } = checkerWith([r404, failure]);
    assert.equal((await checker.check()).status, 'unpublished');
    const answer = await checker.check({ force: true });
    assert.equal(answer.status, 'unavailable', `${failure} after a 404 → unavailable`);
    assert.equal(answer.error, failure === 'throw' ? 'ENOTFOUND' : 'The operation was aborted due to timeout');
  }
});

test('after a 404, an unparseable JSON body and a body without version are unavailable, not unpublished', async () => {
  const bad = checkerWith([r404, 'badjson']);
  assert.equal((await bad.checker.check()).status, 'unpublished');
  const answer = await bad.checker.check({ force: true });
  assert.equal(answer.status, 'unavailable', 'a 200 with HTML is a broken answer, not "not published"');
  assert.match(answer.error, /Unexpected token/);
  const empty = checkerWith([r404, { ok: true, status: 200, json: async () => ({}) }]);
  assert.equal((await empty.checker.check()).status, 'unpublished');
  const noVersion = await empty.checker.check({ force: true });
  assert.equal(noVersion.status, 'unavailable');
  assert.equal(noVersion.error, 'registry answer has no version');
  assert.equal(noVersion.latestVersion, null);
});

test('a successful version answer after a 404 is ok again, and a later failure is unavailable; a second 404 latches only for that answer', async () => {
  const { checker, calls } = checkerWith([r404, r200('8.6.129'), r500, r404, r500]);
  assert.equal((await checker.check()).status, 'unpublished');
  const ok = await checker.check({ force: true });
  assert.equal(ok.status, 'ok');
  assert.equal(ok.latestVersion, '8.6.129');
  assert.equal(ok.updateAvailable, true);
  assert.equal('error' in ok, false, 'a clean answer carries no error field');
  const failed = await checker.check({ force: true });
  assert.equal(failed.status, 'unavailable');
  assert.equal(failed.error, 'registry HTTP 500');
  const missing = await checker.check({ force: true });
  assert.equal(missing.status, 'unpublished');
  const failedAgain = await checker.check({ force: true });
  assert.equal(failedAgain.status, 'unavailable');
  assert.equal(failedAgain.error, 'registry HTTP 500');
  assert.equal(calls(), 5);
});

test('a fresh network failure is unavailable (unchanged), and the cache still avoids extra calls without force', async () => {
  const { checker, calls } = checkerWith(['throw', r500, r200('8.6.129')]);
  const first = await checker.check();
  assert.equal(first.status, 'unavailable');
  assert.equal(first.error, 'ENOTFOUND');
  const cached = await checker.check();
  assert.equal(cached, first, 'inside the cache window the same cached answer is returned without a fetch');
  assert.equal(calls(), 1);
  const second = await checker.check({ force: true });
  assert.equal(second.status, 'unavailable');
  const third = await checker.check({ force: true });
  assert.equal(third.status, 'ok');
  assert.equal(third.updateAvailable, true);
});

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS } from '../../src/host/config.js';
import { createTools } from '../../src/host/tools/tools.js';
import { openTestStore } from '../helpers.mjs';

/**
 * Two clocks, and neither may do the other's job.
 *
 * μ is the internal measurement: it advances with growth and use, it is what drift and decay are expressed in, and it is
 * the only clock the store consults when it decides anything. Absolute time is the external frame the whole memory space
 * drifts through — and the only thing that lets a model make sense of a person saying "as we discussed just now".
 *
 * A relative unit cannot answer a question phrased against a calendar, and a calendar cannot answer "is this still
 * fresh". The design once banned calendar dates from the output outright; that was right about the danger and wrong
 * about the fix, so the rule became narrower: render the instant, never read it to decide.
 *
 * Both halves of that rule are tested here, because the dangerous half is the one nobody writes a test for.
 */

const harness = (t) => {
  const opened = openTestStore(t);
  const defs = createTools({
    store: opened.store,
    config: (key) => DEFAULTS[key],
    log: undefined,
    hostVersion: '0.2.2-rc.3',
  });
  const byName = new Map(defs.map((definition) => [definition.name, definition]));
  const exec = {
    agent: { session: { id: 'session-two-clocks', header: { cwd: opened.home, agentPreset: 'ptc' } } },
    signal: { aborted: false },
  };
  return { ...opened, byName, exec };
};

const record = (byName, exec, title) =>
  byName.get('loci_record').execute(
    {
      class: 'episode',
      title,
      body: '正文。',
      situation: 's',
      attempt: 'a',
      outcome: 'o',
      next: 'n',
      evidence: 'tool/call 1',
      sessionTitle: '排查端口',
    },
    exec,
  );

test('a recall result shows when the memory was saved, as an observation', async (t) => {
  const { byName, exec } = harness(t);
  await record(byName, exec, '带日期的记忆');

  const result = await byName.get('loci_recall').execute({ query: '带日期的记忆' }, exec);
  const text = byName.get('loci_recall').output.render({}, result)[0].text;

  // A real date and time, so a reader can connect it to a person's "yesterday".
  assert.match(text, /saved \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  // And μ is still there, because the two answer different questions.
  assert.match(text, /drift \d+/);
});

test('a get result shows the saved instant too', async (t) => {
  const { byName, exec } = harness(t);
  const written = await record(byName, exec, '单条读取');

  const result = await byName.get('loci_get').execute({ id: written.entry.id }, exec);
  const text = byName.get('loci_get').output.render({}, result)[0].text;
  assert.match(text, /saved: \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
});

test('ordering is by μ, not by the calendar', async (t) => {
  const { store, byName, exec } = harness(t);
  const first = await record(byName, exec, '先记的但很旧');
  const second = await record(byName, exec, '后记的但很新');

  // Force the two clocks to disagree: the first entry is far older in μ and newer on the calendar.
  store.db.prepare('UPDATE memory SET mu_processed = 0 WHERE id = ?').run(first.entry.id);
  store.db.prepare('UPDATE memory SET mu_processed = 500 WHERE id = ?').run(second.entry.id);
  store.db.prepare('UPDATE memory SET recorded_at = ? WHERE id = ?').run(Date.now() + 86_400_000, first.entry.id);
  store.db.prepare('UPDATE memory SET recorded_at = ? WHERE id = ?').run(Date.now() - 86_400_000, second.entry.id);

  const result = await byName.get('loci_recall').execute({ query: '记的但很' }, exec);
  const driftOf = (id) => result.groups.episode.find((entry) => entry.id === id).drift;

  // The calendar says the second entry is older; μ says the first one is. μ wins, because μ is the clock the store is
  // allowed to think with.
  assert.ok(driftOf(first.entry.id) > driftOf(second.entry.id), 'drift must come from μ, not from recorded_at');
});

test('nothing about retrieval consults the calendar', async (t) => {
  const { store, byName, exec } = harness(t);
  await record(byName, exec, '一条普通记忆');

  // Move every wall-clock column into the far future. If any query read them to decide something, the entry would
  // vanish from recall, expire, or reorder. It must do none of those things.
  store.db.prepare('UPDATE memory SET recorded_at = ?, created_at = ?, updated_at = ?').run(
    Date.now() + 3_155_760_000_000,
    Date.now() + 3_155_760_000_000,
    Date.now() + 3_155_760_000_000,
  );

  const result = await byName.get('loci_recall').execute({ query: '一条普通记忆' }, exec);
  assert.equal(result.groups.episode.length, 1, 'a future timestamp must not hide a memory from recall');

  // And an ancient one must not expire it either.
  store.db.prepare('UPDATE memory SET recorded_at = ?, created_at = ?, updated_at = ?').run(0, 0, 0);
  const old = await byName.get('loci_recall').execute({ query: '一条普通记忆' }, exec);
  assert.equal(old.groups.episode.length, 1, 'an ancient timestamp must not expire a memory');
});

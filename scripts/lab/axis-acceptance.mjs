#!/usr/bin/env node
/**
 * The axis's six acceptance criteria, measured instead of asserted.
 *
 * `docs/MEMORY-UNITS.md` §4 states them and how each should be checked, and the gap audit records that not one has ever been
 * measured ("§19 目前只有形状断言"). This script runs them against a **synthetic store in a temp directory** — never the live one —
 * and prints one line per criterion with the numbers behind the verdict.
 *
 *   node scripts/lab/axis-acceptance.mjs            # all six, plus a read-only histogram of the live store
 *   node scripts/lab/axis-acceptance.mjs --json
 *
 * Exit code is 1 when an applicable criterion fails. A criterion that cannot be measured yet says N/A **with the reason**, because
 * "not applicable" and "passing" are different facts.
 */
import { copyFileSync, existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = (path) => new URL(`../../${path}`, import.meta.url).href;
const { Store } = await import(repo('src/host/store/store.js'));
const { ensureMemoryRoot, layout, resolveDshHome, resolveMemoryRoot } = await import(repo('src/host/paths.js'));
const { effectiveConfig } = await import(repo('src/host/config.js'));
const { resolveScopes } = await import(repo('src/host/scope.js'));

const asJson = process.argv.includes('--json');
const results = [];
const record = (name, verdict, detail) => results.push({ name, verdict, detail });

const home = mkdtempSync(join(tmpdir(), 'loci-axis-acceptance-'));
const root = ensureMemoryRoot(join(home, 'memory', 'loci'));
const config = effectiveConfig({});
const clock = { now: Date.UTC(2026, 10, 1, 0, 0, 0) };
const store = new Store({
  memoryRoot: root,
  paths: layout(root),
  config,
  live: (key) => config[key],
  now: () => clock.now,
  pluginVersion: 'acceptance',
});
const scopes = resolveScopes({ sessionId: 'acceptance', cwd: home });
const fields = { scope: 'workspace', scopeKey: scopes.workspace, scopeLabel: scopes.labels.workspace };

const positions = () => new Map(store.muPositions().entries.map((entry) => [entry.id, entry.p]));

/** Advance the memory clock by writing filler entries: μ moves on work, never on wall time. */
const bump = (times) => {
  for (let i = 0; i < times; i += 1) {
    clock.now += 60_000;
    store.write(entry(`bump-${bumpCount++}`));
  }
};
let bumpCount = 0;
const entry = (suffix) => ({
  ...fields,
  class: 'episode',
  trustSource: 'user',
  title: `验收判据条目 ${suffix}`,
  body: `验收判据条目 ${suffix} 的正文，用于测量轴的行为。`,
  situation: '测量',
  attempt: '写入',
  outcome: '已写入',
  next: '继续测量',
  evidence: `验收判据条目 ${suffix} 的正文，用于测量轴的行为。`,
});

// ── 1. 冻结性 — no work, nothing moves ────────────────────────────────────────────────────────────────────────────
{
  const a = store.write(entry('freeze'));
  const before = positions();
  const clockBefore = store.muNow();
  // Reading the store must not advance time. Three reads, then compare.
  store.muPositions();
  store.get(a.entry.id);
  store.muPositions();
  const after = positions();
  const moved = [...before.entries()].filter(([id, p]) => Math.abs((after.get(id) ?? p) - p) > 1e-9);
  record(
    '冻结性',
    moved.length === 0 && store.muNow() === clockBefore ? 'PASS' : 'FAIL',
    `clock ${clockBefore} → ${store.muNow()} · ${moved.length} position(s) moved after read-only access`,
  );
}

// ── 2. 入口缓冲区 — a flood must never push an existing entry right ───────────────────────────────────────────────
{
  const seeded = store.write(entry('buffer-anchor'));
  const before = store.muPositions().entries.find((row) => row.id === seeded.entry.id)?.p ?? null;
  for (let i = 0; i < 20; i += 1) {
    clock.now += 60_000;
    store.write(entry(`flood-${i}`));
  }
  const after = store.muPositions().entries.find((row) => row.id === seeded.entry.id)?.p ?? null;
  const delta = before === null || after === null ? null : after - before;
  record(
    '入口缓冲区',
    delta !== null && delta <= 1e-9 ? 'PASS' : 'FAIL',
    `existing entry p ${before?.toFixed(2)} → ${after?.toFixed(2)} (Δ ${delta?.toFixed(2)}); a flood may drag it left, never right`,
  );
}

// ── 3. 时间只向前 — heavy recall must not park an entry at the entrance ─────────────────────────────────────────
{
  const used = store.write(entry('clock'));
  const start = store.muPositions().entries.find((row) => row.id === used.entry.id)?.p ?? null;
  let previous = start;
  let worst = -Infinity;
  let rightward = 0;
  for (let i = 0; i < 12; i += 1) {
    // Work happens between recalls: a memory that is used constantly while the world moves on must still drift left overall.
    bump(5);
    store.recordRead(used.entry.id);
    const now = store.muPositions().entries.find((row) => row.id === used.entry.id)?.p ?? null;
    if (now !== null && previous !== null && now > previous + 1e-9) rightward += 1;
    if (now !== null) worst = Math.max(worst, now);
    previous = now;
  }
  record(
    '时间只向前',
    start !== null && worst <= start + 1e-9 ? 'PASS' : 'FAIL',
    `start ${start?.toFixed(2)} · highest after 12 recalls (with ${bumpCount} writes between) ${worst.toFixed(2)} · ${rightward} rightward step(s)`,
  );
}

// ── 4. 无深渊 — a sunk entry must be liftable by one recall ───────────────────────────────────────────────────
{
  const stale = store.write(entry('abyss'));
  const id = stale.entry.id;
  // Put the anchor 350 μ left of the habitat, at the current clock: p = p_base − (now − mu_base) = −350.
  const now = store.muNow();
  store.db.prepare('UPDATE memory_usage SET p_base = ?, mu_base = ? WHERE id = ?').run(-350, now, id);
  const sunk = store.muPositions().entries.find((row) => row.id === id)?.p ?? null;
  store.recordRead(id);
  const rescued = store.muPositions().entries.find((row) => row.id === id)?.p ?? null;
  const gain = sunk === null || rescued === null ? null : rescued - sunk;
  // The floor in `recallBoost` is 0.1 μ: one recall must move a sunk entry by at least that much, in the right direction.
  record(
    '无深渊',
    gain !== null && gain >= 0.1 ? 'PASS' : 'FAIL',
    `sunk to p ${sunk?.toFixed(2)} · after one recall ${rescued?.toFixed(2)} (Δ ${gain?.toFixed(2)}, floor 0.10)`,
  );
}

// ── 5. 消化区收敛 — needs a digest action; report N/A honestly if there is none ─────────────────────────────────
{
  // The criterion is "a new memory is organised within K μ, and a second pass through the digestive region changes nothing".
  // That presupposes an action that organises. `loci_revise` offers keep/modify/compress/contest/prune, and maintenance
  // reindexes; none of them is the automatic digest this criterion describes.
  record(
    '消化区收敛',
    'N/A',
    'no automatic digest action exists (revise actions are human/model decisions; maintenance reindexes only), so a second pass cannot be compared',
  );
}

// ── 6. 三档分布 — histogram of the live store, read from a migrated copy ───────────────────────────────────────
{
  const liveRoot = resolveMemoryRoot(resolveDshHome(''));
  let histogram = null;
  const copyDir = mkdtempSync(join(tmpdir(), 'loci-axis-histogram-'));
  let copy = null;
  try {
    for (const name of ['memory.db', 'memory.db-wal', 'memory.db-shm']) {
      const from = join(liveRoot, name);
      if (existsSync(from)) copyFileSync(from, join(copyDir, name));
    }
    const copyConfig = effectiveConfig({});
    copy = new Store({
      memoryRoot: copyDir,
      paths: layout(copyDir),
      config: copyConfig,
      live: (key) => copyConfig[key],
      pluginVersion: 'acceptance',
    });
    const rows = copy.muPositions().entries;
    const muNow = copy.muNow();
    // 8.6.183: use the store's effective entrance depth, not a hard-coded 400, so a configured R cannot drift
    // from the buckets the store itself uses for regions.
    const rawEntrance = Number(copyConfig.axisEntranceDepth);
    const R = Number.isFinite(rawEntrance) && rawEntrance > 0 ? rawEntrance : 400;
    const buckets = { entrance: 0, spreading: 0, nearZero: 0, sunk: 0 };
    for (const row of rows) {
      const p = Number(row.p);
      if (p >= 0.6 * R) buckets.entrance += 1;
      else if (p >= 0.05 * R) buckets.spreading += 1;
      else if (p >= -0.05 * R) buckets.nearZero += 1;
      else buckets.sunk += 1;
    }
    histogram = { total: rows.length, buckets, muNow, R };
    copy.close();
    copy = null;
  } catch (error) {
    histogram = { error: String(error?.message ?? error).slice(0, 140) };
  } finally {
    try {
      copy?.close();
    } catch {
      /* keep the original failure */
    }
    rmSync(copyDir, { recursive: true, force: true });
  }

  if (histogram?.error !== undefined) {
    record('三档分布', 'N/A', `live store unreadable: ${histogram.error}`);
  } else {
    const shape = `${histogram.total} entries · entrance ${histogram.buckets.entrance} · spreading ${histogram.buckets.spreading} · nearZero ${histogram.buckets.nearZero} · sunk ${histogram.buckets.sunk}`;
    const peakNearZero = histogram.buckets.nearZero >= Math.max(1, Math.round(histogram.total * 0.5));
    // 8.6.183: a fresh entry lands at +R and travels left one μ per μ; recalls do not move a positive position
    // right, and the near-zero bucket starts below +0.05R. So a store with clock ≤ 0.95R cannot yet have any
    // entry in that bucket from a fresh write — absence is expected, not a failed shape. (An imported/legacy
    // entry may already sit there; peakNearZero is checked first so a real peak still passes.)
    const minClockForNearZero = 0.95 * histogram.R;
    const young = histogram.muNow <= minClockForNearZero;
    record(
      '三档分布',
      peakNearZero ? 'PASS' : young ? 'PENDING' : 'FAIL',
      `${shape} · clock ${histogram.muNow.toFixed(1)} μ of R=${histogram.R}${peakNearZero ? '' : young ? ` — too young for the shape to exist yet (needs > ${minClockForNearZero.toFixed(0)} μ)` : ''}`,
    );
  }
}

store.close();
rmSync(home, { recursive: true, force: true });

if (asJson) {
  console.log(JSON.stringify(results, null, 2));
} else {
  for (const row of results) console.log(`${row.verdict.padEnd(5)} ${row.name}\n      ${row.detail}`);
  const tally = (verdict) => results.filter((row) => row.verdict === verdict).length;
  console.log(
    `\n${tally('PASS')} passed · ${tally('FAIL')} failed · ${tally('PENDING')} pending · ${tally('N/A')} not applicable · ${results.length} criteria`,
  );
}
process.exitCode = results.some((row) => row.verdict === 'FAIL') ? 1 : 0;

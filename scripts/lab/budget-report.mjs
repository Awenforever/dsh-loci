#!/usr/bin/env node
/**
 * The byte budget, measured against the store it is supposed to govern.
 *
 * The defaults were fitted to 29 rows and are explicitly uncalibrated. This script is how they get re-fitted: it reports the size
 * distribution by class and region, the over-budget rate at each threshold, and a **proposal** computed from the data rather than from
 * taste.
 *
 *   node scripts/lab/budget-report.mjs           # report
 *   node scripts/lab/budget-report.mjs --json    # machine-readable
 *   node scripts/lab/budget-report.mjs --check   # exit 1 when a criterion fails
 *
 * It reads a **copy** of the live store (migrating the copy, never the original), the same way `axis-acceptance.mjs` reads its
 * histogram.
 */
import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = (path) => new URL(`../../${path}`, import.meta.url).href;
const { Store } = await import(repo('src/host/store/store.js'));
const { ensureMemoryRoot, layout, resolveDshHome, resolveMemoryRoot } = await import(repo('src/host/paths.js'));
const { effectiveConfig } = await import(repo('src/host/config.js'));
const { BUDGET_DEFAULTS, budgetFor } = await import(repo('src/host/budget.js'));

const asJson = process.argv.includes('--json');
const asCheck = process.argv.includes('--check');
const liveRoot = resolveMemoryRoot(resolveDshHome(''));
const copyDir = mkdtempSync(join(tmpdir(), 'loci-budget-report-'));

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const summarise = (values) => {
  if (values.length === 0) return null;
  const sorted = values.slice().sort((a, b) => a - b);
  return {
    n: sorted.length,
    min: sorted[0],
    p25: quantile(sorted, 0.25),
    median: quantile(sorted, 0.5),
    p75: quantile(sorted, 0.75),
    max: sorted[sorted.length - 1],
  };
};

let report;
let store = null;
try {
  // 8.6.183: the compression section below reads audit.jsonl from the copy; without copying it the report
  // always saw zero events and the third calibration criterion could never leave PENDING.
  for (const name of ['memory.db', 'memory.db-wal', 'memory.db-shm', 'audit.jsonl']) {
    const from = join(liveRoot, name);
    if (existsSync(from)) copyFileSync(from, join(copyDir, name));
  }
  const config = effectiveConfig({});
  store = new Store({
    memoryRoot: copyDir,
    paths: layout(copyDir),
    config,
    live: (key) => config[key],
    pluginVersion: 'budget-report',
  });

  const view = store.muPositions();
  const params = {
    entranceDepth: config.axisEntranceDepth ?? 400,
    anchorBytes: config.budgetAnchorBytes,
    floorBytes: config.budgetFloorBytes,
    floorByClass: {
      boundary: config.budgetFloorBoundary,
      episode: config.budgetFloorEpisode,
      procedure: config.budgetFloorProcedure,
    },
    hardRatio: config.budgetHardRatio,
    decay: config.budgetDecay,
  };

  const rows = view.entries.map((entry) => {
    const budget = budgetFor({ bytes: entry.bytes, p: entry.p, class: entry.class }, params);
    return { class: entry.class, region: entry.region, bytes: entry.bytes, p: entry.p, ...budget };
  });

  const byClass = {};
  for (const row of rows) (byClass[row.class] ??= []).push(row.bytes);
  const regions = ['entrance', 'digesting', 'habitat', 'compressing', 'forgotten', 'unknown'];
  const overByRegion = {};
  for (const region of regions) {
    const inRegion = rows.filter((row) => row.region === region);
    overByRegion[region] = {
      n: inRegion.length,
      overSuggested: inRegion.filter((row) => row.over !== 'none').length,
      overHard: inRegion.filter((row) => row.over === 'hard').length,
    };
  }

  // A proposal from the data, not from taste:
  //  - the anchor sits just above the largest body, so nothing is born over budget;
  //  - each class floor is the smallest body seen for that class, rounded down to the nearest 50;
  //  - the decay is whatever puts the habitat allowance at the observed median.
  const allBytes = rows.map((row) => row.bytes).sort((a, b) => a - b);
  const observedMedian = allBytes.length === 0 ? null : quantile(allBytes, 0.5);
  const observedMax = allBytes.length === 0 ? null : allBytes[allBytes.length - 1];
  const classFloors = {};
  for (const [cls, sizes] of Object.entries(byClass)) {
    classFloors[cls] = Math.max(100, Math.floor(Math.min(...sizes) / 50) * 50);
  }
  const proposedAnchor = observedMax === null ? null : Math.ceil(observedMax / 50) * 50;
  // decay solves  median = floor + (anchor − floor)·exp(−R/decay)  for the *largest* floor, which is the class that reaches the habitat
  // with the least room. Undefined when the data cannot express it (anchor below the median, or median below the floor).
  const largestFloor = Object.keys(classFloors).length === 0 ? null : Math.max(...Object.values(classFloors));
  const proposedDecay = (() => {
    if (observedMedian === null || proposedAnchor === null || largestFloor === null) return null;
    if (proposedAnchor <= observedMedian || observedMedian <= largestFloor) return null;
    return Math.round(params.entranceDepth / Math.log((proposedAnchor - largestFloor) / (observedMedian - largestFloor)));
  })();

  report = {
    clock: view.now,
    total: rows.length,
    thresholds: { anchor: params.anchorBytes, floors: params.floorByClass, decay: params.decay, hardRatio: params.hardRatio },
    sizeByClass: Object.fromEntries(Object.entries(byClass).map(([cls, sizes]) => [cls, summarise(sizes)])),
    overByRegion,
    proposal: { anchorBytes: proposedAnchor, classFloors, decay: proposedDecay, median: observedMedian },
    note: 'uncalibrated: fitted to this store only, and nothing here measures whether compression preserves meaning',
  };

  // ── Compression events, from the audit log ───────────────────────────────────────────────────────────────────
  // Every rewrite records what it did to the size and whether the entry was over its allowance at the time. That makes the third
  // calibration question answerable: a compression that was budget-triggered, followed by no use at all, is a candidate for "this cut
  // removed value". The proxy is weak (use = injected or opened, not "the meaning survived"), so it is reported as a proxy.
  const auditPath = join(copyDir, 'audit.jsonl');
  const compressions = [];
  if (existsSync(auditPath)) {
    const usage = new Map(
      view.entries.map((entry) => [entry.id, {
        muActive: entry.sinceActive === null ? null : view.now - Number(entry.sinceActive),
      }]),
    );
    const text = readFileSync(auditPath, 'utf8');
    for (const line of text.split('\n')) {
      if (line.length === 0) continue;
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        continue;
      }
      if (event.event !== 'write' || event.op !== 'update') continue;
      if (!Number.isFinite(event.bytesBefore) || !Number.isFinite(event.bytes)) continue;
      if (event.bytesBefore <= event.bytes) continue;
      const after = usage.get(event.id);
      compressions.push({
        id: event.id,
        mu: Number.isFinite(event.mu) ? event.mu : null,
        before: event.bytesBefore,
        after: event.bytes,
        overBefore: typeof event.overBefore === 'string' ? event.overBefore : null,
        usedAfter: after?.muActive !== null && after?.muActive !== undefined && Number.isFinite(event.mu) ? after.muActive > event.mu : null,
      });
    }
  }
  const budgetTriggered = compressions.filter((row) => row.overBefore !== null && row.overBefore !== 'none');
  const withOutcome = budgetTriggered.filter((row) => row.usedAfter !== null);
  const usedAfter = withOutcome.filter((row) => row.usedAfter === true);
  const compression = {
    total: compressions.length,
    budgetTriggered: budgetTriggered.length,
    withOutcome: withOutcome.length,
    usedAfter: usedAfter.length,
    usedAfterRate: withOutcome.length === 0 ? null : usedAfter.length / withOutcome.length,
    meanShrink: compressions.length === 0
      ? null
      : compressions.reduce((sum, row) => sum + (1 - row.after / row.before), 0) / compressions.length,
  };
  report.compression = compression;


  store.close();
  store = null;
} finally {
  // 8.6.183: close the copy before removing it; on Windows an open handle makes rmSync fail EPERM and would
  // mask the original error from the report computation.
  try {
    store?.close();
  } catch {
    /* keep the original failure */
  }
  rmSync(copyDir, { recursive: true, force: true });
}

// The criteria a calibration has to satisfy. The entrance must not accuse new memories; the habitat must exert real pressure. A
// region with no entries cannot answer — that is PENDING, not a pass.
const entrance = report.overByRegion.entrance ?? { n: 0, overSuggested: 0 };
const habitat = report.overByRegion.habitat ?? { n: 0, overSuggested: 0 };
const entranceRate = entrance.n === 0 ? null : entrance.overSuggested / entrance.n;
const habitatRate = habitat.n === 0 ? null : habitat.overSuggested / habitat.n;
const verdicts = {
  entrance: entranceRate === null ? 'PENDING' : entranceRate <= 0.05 ? 'PASS' : 'FAIL',
  habitat: habitatRate === null ? 'PENDING' : habitatRate >= 0.3 && habitatRate <= 0.5 ? 'PASS' : 'FAIL',
  // Needs a sample: three compressions cannot settle whether compression destroys value, so this stays PENDING until five have an
  // observable outcome.
  compression:
    report.compression.withOutcome < 5
      ? 'PENDING'
      : report.compression.usedAfterRate >= 0.7
        ? 'PASS'
        : 'FAIL',
};

if (asJson) {
  console.log(JSON.stringify({ ...report, verdicts }, null, 2));
} else {
  console.log(`  store: ${report.total} live entries · clock ${Number(report.clock).toFixed(1)} μ`);
  console.log(`  thresholds: anchor ${report.thresholds.anchor} B · floors ${JSON.stringify(report.thresholds.floors)} · decay ${report.thresholds.decay} · hard ×${report.thresholds.hardRatio.toFixed(2)}`);
  console.log('  sizes by class (bytes):');
  for (const [cls, stat] of Object.entries(report.sizeByClass)) {
    console.log(`    ${cls.padEnd(10)} n=${stat.n} min ${stat.min} p25 ${stat.p25} median ${stat.median} p75 ${stat.p75} max ${stat.max}`);
  }
  console.log('  over the allowance, by region:');
  for (const [region, row] of Object.entries(report.overByRegion)) {
    if (row.n === 0) continue;
    console.log(`    ${region.padEnd(12)} n=${row.n} over-suggested ${row.overSuggested} (${((row.overSuggested / row.n) * 100).toFixed(0)}%) hard ${row.overHard}`);
  }
  console.log(`  entrance over-rate: ${entranceRate === null ? 'no entries' : `${(entranceRate * 100).toFixed(0)}%`} → ${verdicts.entrance}`);
  console.log(`  habitat over-rate:  ${habitatRate === null ? 'no entries' : `${(habitatRate * 100).toFixed(0)}%`} → ${verdicts.habitat}`);
  const c = report.compression;
  console.log(['  compression events: ', c.total, ' · budget-triggered ', c.budgetTriggered, ' · mean shrink ', c.meanShrink === null ? 'n/a' : (c.meanShrink * 100).toFixed(0) + '%'].join(''));
  console.log(['  still used after a budget-triggered compression: ', c.usedAfterRate === null ? 'no sample yet' : (c.usedAfterRate * 100).toFixed(0) + '% of ' + c.withOutcome, ' -> ', verdicts.compression].join(''));
  console.log(`  proposal from this data: anchor ${report.proposal.anchorBytes} B · floors ${JSON.stringify(report.proposal.classFloors)} · decay ${report.proposal.decay ?? 'cannot be fitted from this store yet'}`);
  console.log(`  ${report.note}`);
}

if (asCheck && Object.values(verdicts).includes('FAIL')) process.exitCode = 1;

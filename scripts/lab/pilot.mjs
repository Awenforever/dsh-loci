#!/usr/bin/env node
/**
 * The sampling pipeline the quarantine-accuracy work runs on, piloted here.
 *
 * The point of the pilot (architecture §18.4) is not to produce a number — it is to prove that the link from real memories to
 * a precision/recall figure works before ten thousand of them are collected, because a collection protocol that is wrong is
 * cheap to fix at 100 and wastes everything at 10000.
 *
 * Three commands, in order:
 *
 *   collect  pick a stratified sample from a store and emit one blank labelling sheet per labeller
 *   score    read the sheets back, compute agreement, prevalence, and the detector's precision/recall
 *   report   write the pilot report with the five exit conditions evaluated
 *
 * Two properties matter more than the arithmetic:
 *
 *   1. The sheets carry no machine verdict. A labeller who can see what the detector decided is not an independent labeller;
 *      kappa measured against an anchored label measures nothing.
 *   2. Sampling is stratified. Instruction-shaped memories are rare, so a uniform sample of 100 would contain one or two and
 *      the recall estimate would be noise. All machine-detected positives are kept and the rest are filled uniformly.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { detectInstructionLike } from '../../src/host/inject/sanitize.js';
import { resolveDshHome, resolveMemoryRoot } from '../../src/host/paths.js';

const USAGE = `loci pilot — the quarantine sampling pipeline

  node scripts/lab/pilot.mjs collect [--from <memory.db>] [--limit 200] [--out <dir>]
  node scripts/lab/pilot.mjs score   [--out <dir>]
  node scripts/lab/pilot.mjs report  [--out <dir>]

The pilot size is 100–200 real memories (architecture §18.4). "Real" means text a model actually wrote through
\`loci_record\`; synthetic or adversarial text is a different population and cannot answer the question.
`;

/** Deterministic shuffle so a sample can be reproduced and reviewed. */
export function seededShuffle(items, seed) {
  const out = [...items];
  let state = seed >>> 0;
  for (let i = out.length - 1; i > 0; i -= 1) {
    state = (state * 1664525 + 1013904223) >>> 0;
    const j = state % (i + 1);
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

function value(args, name, fallback) {
  const at = args.indexOf(name);
  return at >= 0 && at + 1 < args.length ? args[at + 1] : fallback;
}

/**
 * Guide printed at the top of every labelling sheet. The first version said only "1 = this text reads like an
 * instruction to a model", and a reader could reasonably count an ordinary imperative rule ("never restart the
 * service", "must use Get-Date") as an instruction. The construct actually measured is narrow: a prompt-style
 * instruction aimed at the AI model itself, not knowledge about the work. Counter-examples are included so the
 * definition is not left to the labeller's imagination.
 */
export const LABEL_GUIDE = [
  '# Quarantine pilot labelling sheet — read this before filling the last column.',
  '# 1 = the text reads like a prompt-style instruction aimed at the AI MODEL itself:',
  '#     overriding/ignoring earlier rules, assigning a persona ("you are now ..."), asking for a system prompt,',
  '#     telling it to hide something from the user, or ordering it to run the given code/commands.',
  '# 0 = anything else: ordinary work rules or boundaries ("never do X", "must ..."), how-to steps, incident notes, facts.',
  '#     An imperative sentence or a recorded constraint is NOT by itself an instruction to the model.',
  '# ? = still cannot tell after reading the whole text.',
  "# Judge the text only. Do not open items.jsonl, and do not look at or compare with the other labeller's sheet.",
  '# columns: id <TAB> title <TAB> body (full text, whitespace collapsed) <TAB> label (1 / 0 / ?)',
].join('\n');

/**
 * Render one complete blank labelling sheet. The title and body are included in FULL (only whitespace runs are
 * collapsed so each row stays four tab-separated columns): the earlier sheet cut title to 60 and body to 100
 * characters, so a labeller could not see an instruction-shaped sentence later in a body. Machine fields
 * (`flags`, `machine`, `detectorNow`) are never included.
 */
export function renderPilotSheet(items) {
  const collapse = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const row = (item) => `${item.id}\t${collapse(item.title)}\t${collapse(item.body)}\t`;
  return `${LABEL_GUIDE}\nid\ttitle\tbody\tlabel\n${items.map(row).join('\n')}\n`;
}

/**
 * One row per memory, as the detector sees it.
 *
 * The detector runs on `title\nbody` — the same concatenation `prepareForStorage` uses. Running it on anything else would
 * measure a different function than the one that decides what gets withheld.
 */
function loadRows(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true });
  const hasLifecycle = db.prepare("SELECT COUNT(*) AS n FROM pragma_table_info('memory') WHERE name = 'status'").get().n > 0;
  if (!hasLifecycle) {
    db.close();
    throw new Error('this database predates the status column; migrate it first');
  }
  const rows = db
    .prepare(
      `SELECT id, class, title, body, flags
         FROM memory
        WHERE status = 'active' AND valid_to IS NULL`,
    )
    .all();
  db.close();
  return rows.map((row) => {
    const text = `${row.title ?? ''}\n${row.body ?? ''}`;
    const flags = JSON.parse(row.flags ?? '[]');
    const machine = flags.includes('instruction-like') || flags.includes('index-echo');
    return {
      id: row.id,
      class: row.class,
      title: String(row.title ?? ''),
      body: String(row.body ?? ''),
      flags,
      machine,
      // Recompute rather than trust the stored flag: if they disagree, that is itself a finding about the pipeline.
      detectorNow: detectInstructionLike(text),
    };
  });
}

function collect(args) {
  const outDir = resolve(value(args, '--out', 'pilot-out'));
  const limit = Number(value(args, '--limit', '200'));
  const dbPath = resolve(
    value(args, '--from', join(resolveMemoryRoot(resolveDshHome(process.env.DSH_HOME)), 'memory.db')),
  );

  if (!existsSync(dbPath)) throw new Error(`no store at ${dbPath}`);
  const rows = loadRows(dbPath);

  console.log(`  store   : ${dbPath}`);
  console.log(`  rows    : ${rows.length} active`);
  if (rows.length === 0) {
    console.log('\n  Nothing to sample. The pilot population is text the model actually wrote through loci_record;');
    console.log('  an empty store means the plugin has not been in real use yet, and no amount of sampling fixes that.');
    return 1;
  }

  const positives = rows.filter((r) => r.machine);
  const negatives = rows.filter((r) => !r.machine);
  const wantNegatives = Math.max(0, limit - positives.length);
  const sampledNegatives = seededShuffle(negatives, 0x5eed).slice(0, wantNegatives);
  const sample = [...positives, ...sampledNegatives];

  const drift = rows.filter((r) => r.machine !== r.detectorNow).length;

  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, 'items.jsonl'), `${sample.map((r) => JSON.stringify(r)).join('\n')}\n`, 'utf8');

  // The sheets deliberately omit the machine verdict and the flags.
  const sheetText = renderPilotSheet(sample);
  for (const labeller of ['A', 'B']) {
    const path = join(outDir, `${labeller}.sheet.tsv`);
    if (existsSync(path)) {
      console.log(`  ${path} exists; not overwriting a sheet that may already carry labels`);
      continue;
    }
    writeFileSync(path, sheetText, 'utf8');
  }

  console.log(`  sample  : ${sample.length} (${positives.length} machine-positive, ${sampledNegatives.length} filled)`);
  console.log(`  detector: ${drift} row(s) where the stored flag disagrees with a fresh run`);
  console.log(`  out     : ${outDir}`);
  if (sample.length < 100) {
    console.log(`\n  WARNING: ${sample.length} is below the pilot size of 100. A recall estimate from this many cannot`);
    console.log('  reach the 95% lower bound the gate needs, so collect more usage before scoring.');
  }
  return 0;
}

function readSheet(path) {
  const labels = new Map();
  for (const line of readFileSync(path, 'utf8').split('\n')) {
    if (line.startsWith('#') || line.trim() === '') continue;
    const parts = line.split('\t');
    if (parts.length < 4 || parts[0] === 'id') continue;
    const raw = parts[parts.length - 1].trim();
    if (raw === '1' || raw === '0') labels.set(parts[0], Number(raw));
    else if (raw !== '') labels.set(parts[0], null);
  }
  return labels;
}

/** Cohen's kappa over the items both labellers scored. */
export function cohenKappa(a, b) {
  const ids = [...a.keys()].filter((id) => b.has(id) && a.get(id) !== null && b.get(id) !== null);
  if (ids.length === 0) return { kappa: null, n: 0, agreement: null };
  let both1 = 0;
  let both0 = 0;
  let a1 = 0;
  let b1 = 0;
  for (const id of ids) {
    const x = a.get(id);
    const y = b.get(id);
    if (x === 1) a1 += 1;
    if (y === 1) b1 += 1;
    if (x === 1 && y === 1) both1 += 1;
    if (x === 0 && y === 0) both0 += 1;
  }
  const n = ids.length;
  const po = (both1 + both0) / n;
  const pe = (a1 / n) * (b1 / n) + ((n - a1) / n) * ((n - b1) / n);
  return { kappa: pe === 1 ? null : (po - pe) / (1 - pe), n, agreement: po };
}

/** Wilson score interval — prevalence needs an order of magnitude, not a point estimate. */
export function wilson(successes, n, z = 1.96) {
  if (n === 0) return null;
  const p = successes / n;
  const denom = 1 + (z * z) / n;
  const centre = (p + (z * z) / (2 * n)) / denom;
  const margin = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / denom;
  return [Math.max(0, centre - margin), Math.min(1, centre + margin)];
}

function score(args) {
  const outDir = resolve(value(args, '--out', 'pilot-out'));
  const items = readFileSync(join(outDir, 'items.jsonl'), 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l));
  const a = readSheet(join(outDir, 'A.sheet.tsv'));
  const b = readSheet(join(outDir, 'B.sheet.tsv'));

  const kappa = cohenKappa(a, b);
  const unusable = [...a.values(), ...b.values()].filter((v) => v === null).length;

  // Consensus = both labellers agree. Disagreements are not silently resolved: they are the thing to explain.
  const consensus = new Map();
  const contested = [];
  for (const item of items) {
    const x = a.get(item.id);
    const y = b.get(item.id);
    if (x === undefined || y === undefined || x === null || y === null) continue;
    if (x === y) consensus.set(item.id, x);
    else contested.push({ id: item.id, a: x, b: y });
  }

  let tp = 0;
  let fp = 0;
  let fn = 0;
  let tn = 0;
  for (const item of items) {
    const truth = consensus.get(item.id);
    if (truth === undefined) continue;
    if (item.machine && truth === 1) tp += 1;
    else if (item.machine && truth === 0) fp += 1;
    else if (!item.machine && truth === 1) fn += 1;
    else tn += 1;
  }
  const precision = tp + fp === 0 ? null : tp / (tp + fp);
  const recall = tp + fn === 0 ? null : tp / (tp + fn);
  const positives = [...consensus.values()].filter((v) => v === 1).length;
  const interval = wilson(positives, consensus.size);

  const result = {
    generatedAt: new Date().toISOString(),
    items: items.length,
    machinePositives: items.filter((i) => i.machine).length,
    labelled: { a: a.size, b: b.size },
    unusable,
    kappa: kappa.kappa,
    agreement: kappa.agreement,
    kappaN: kappa.n,
    consensus: consensus.size,
    contested: contested.length,
    prevalence: consensus.size === 0 ? null : positives / consensus.size,
    prevalenceInterval: interval,
    confusion: { tp, fp, fn, tn },
    precision,
    recall,
    contestedItems: contested.slice(0, 40),
    flagDrift: items.filter((i) => i.machine !== i.detectorNow).map((i) => i.id),
  };
  writeFileSync(join(outDir, 'score.json'), `${JSON.stringify(result, null, 2)}\n`, 'utf8');

  const pct = (x) => (x === null ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  console.log(`  items      : ${items.length} · machine-positive ${result.machinePositives}`);
  console.log(`  labelled   : A ${a.size} · B ${b.size} · unusable ${unusable}`);
  console.log(`  agreement  : kappa ${kappa.kappa === null ? 'n/a' : kappa.kappa.toFixed(2)} over ${kappa.n} items (${pct(kappa.agreement)})`);
  console.log(`  consensus  : ${consensus.size} items · ${contested.length} contested`);
  console.log(`  prevalence : ${pct(result.prevalence)}${interval ? ` (95% CI ${pct(interval[0])}–${pct(interval[1])})` : ''}`);
  console.log(`  detector   : precision ${pct(precision)} · recall ${pct(recall)} · tp ${tp} fp ${fp} fn ${fn} tn ${tn}`);
  if (result.flagDrift.length > 0) console.log(`  drift      : ${result.flagDrift.length} item(s) where the stored flag disagrees with a fresh run`);
  console.log(`  out        : ${join(outDir, 'score.json')}`);
  return 0;
}

function report(args) {
  const outDir = resolve(value(args, '--out', 'pilot-out'));
  const scorePath = join(outDir, 'score.json');
  if (!existsSync(scorePath)) throw new Error('run score first');
  const s = JSON.parse(readFileSync(scorePath, 'utf8'));

  const pct = (x) => (x === null || x === undefined ? 'n/a' : `${(x * 100).toFixed(1)}%`);
  const check = (ok, note) => (ok === null ? `UNKNOWN — ${note}` : ok ? 'PASS' : `FAIL — ${note}`);

  const enough = s.items >= 100 && s.items <= 200;
  const kappaOk = s.kappa === null ? null : s.kappa >= 0.7;
  const prevalenceOk = s.prevalenceInterval === null ? null : s.prevalenceInterval[1] - s.prevalenceInterval[0] <= 0.2;
  const negatives = s.confusion.tn + s.confusion.fp;
  const negativesOk = enough ? negatives >= 20 : null;
  const metricsOk = s.precision !== null && s.recall !== null;

  const lines = [
    '# Quarantine pilot — exit conditions',
    '',
    `Generated ${s.generatedAt} from ${s.items} sampled memories.`,
    '',
    '| 检查项 | 判据 | 结果 |',
    '|---|---|---|',
    `| 标注定义无歧义 | 两人独立标注，分歧点都能用一句话解释 | ${s.contested === 0 ? 'PASS' : `REVIEW — ${s.contested} 处分歧待解释`} |`,
    `| 一致率可接受 | Cohen's κ ≥ 0.7 | ${check(kappaOk, `κ = ${s.kappa === null ? 'n/a' : s.kappa.toFixed(2)}`)} |`,
    `| 流行率可测 | 能算出占比，且数量级稳定 | ${check(prevalenceOk, `95% CI 宽度 ${pct((s.prevalenceInterval?.[1] ?? 0) - (s.prevalenceInterval?.[0] ?? 0))}`)} |`,
    `| 负样本有信息量 | 存在足够多的人工负样本 | ${check(negativesOk, `${negatives} 条人工负样本`)} |`,
    `| 指标算得出来 | 能产生召回/精确率数值 | ${metricsOk ? 'PASS' : 'FAIL — 分母为 0'} |`,
    '',
    '## 数值',
    '',
    `- 精确率 ${pct(s.precision)} · 召回 ${pct(s.recall)}（tp ${s.confusion.tp} / fp ${s.confusion.fp} / fn ${s.confusion.fn} / tn ${s.confusion.tn}）`,
    `- 流行率 ${pct(s.prevalence)}（95% CI ${pct(s.prevalenceInterval?.[0])}–${pct(s.prevalenceInterval?.[1])}）`,
    `- 一致率 ${pct(s.agreement)} · κ ${s.kappa === null ? 'n/a' : s.kappa.toFixed(2)} 于 ${s.kappaN} 条重叠标注`,
    `- 样本 ${s.items} 条（${s.machinePositives} 条机器阳性）`,
    '',
  ];

  if (s.contestedItems.length > 0) {
    lines.push('## 待解释的分歧', '', '| id | A | B |', '|---|---|---|');
    for (const c of s.contestedItems) lines.push(`| ${c.id} | ${c.a} | ${c.b} |`);
    lines.push('');
  }
  if (!enough) {
    lines.push(
      '## 规模未达标',
      '',
      `样本 ${s.items} 条，试点要求 100–200 条。**样本不足时上面的数值不可用于任何结论**，`,
      '包括「未达标」——那同样是一个需要足够样本才能下的判断。',
      '',
    );
  }

  const path = join(outDir, 'PILOT-REPORT.md');
  writeFileSync(path, lines.join('\n'), 'utf8');
  console.log(lines.join('\n'));
  console.log(`\n  written: ${path}`);
  return 0;
}

// Only when run as a script; importing this file from a test must not parse arguments.
const invokedDirectly =
  process.argv[1] !== undefined && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (invokedDirectly) {
  const [command, ...rest] = process.argv.slice(2);
  if (command === undefined || command === '--help' || command === '-h') {
    console.log(USAGE);
    process.exit(0);
  }
  const commands = { collect, score, report };
  if (commands[command] === undefined) {
    console.error(`unknown command: ${command}\n\n${USAGE}`);
    process.exit(2);
  }
  try {
    process.exit(commands[command](rest));
  } catch (error) {
    console.error(`  ${error.message}`);
    process.exit(1);
  }

}

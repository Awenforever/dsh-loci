/**
 * What is actually in the memory, and how much of it is the same thing said twice?
 *
 * Two questions, one pass:
 *  - **Duplication** — pairs that say the same thing in slightly different words. `src/host/store/duplicates.js`
 *    exists; this measures whether anything ever used it.
 *  - **Composition** — what kind of statement each memory is. A memory that is only ever "the user instructed X"
 *    is a quote book, not a memory: it records what was said, never what was learned.
 */
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { readdirSync, statSync } from 'node:fs';
import { bigramJaccard } from '../../src/host/store/tokenize.js';

const snapshots = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'snapshots');
const newest = readdirSync(snapshots)
  .map((name) => join(snapshots, name))
  .filter((path) => statSync(path).isDirectory())
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];

const db = new DatabaseSync(join(newest, 'memory.db'), { readOnly: true });
const rows = db
  .prepare(
    `SELECT m.id, m.kind, m.applies, m.title, m.body, m.evidence, h.status, m.compact_level
       FROM memory m JOIN memory_head h ON h.ord = m.ord
      WHERE h.status = 'verified' AND m.valid_to IS NULL
      ORDER BY m.title`,
  )
  .all();

console.log(`verified live memories: ${rows.length}\n`);

// ---------------------------------------------------------------- duplication

const pairs = [];
for (let i = 0; i < rows.length; i += 1) {
  for (let j = i + 1; j < rows.length; j += 1) {
    const a = `${rows[i].title} ${rows[i].body}`;
    const b = `${rows[j].title} ${rows[j].body}`;
    const score = bigramJaccard(a, b);
    if (score >= 0.5) pairs.push({ score, a: rows[i], b: rows[j] });
  }
}
pairs.sort((x, y) => y.score - x.score);
console.log(`near-duplicate pairs (bigram Jaccard >= 0.5): ${pairs.length}`);
for (const pair of pairs.slice(0, 8)) {
  console.log(`  ${pair.score.toFixed(2)}  ${JSON.stringify(pair.a.title.slice(0, 34))}`);
  console.log(`        ${JSON.stringify(pair.b.title.slice(0, 34))}`);
}

// Did anything merge them? A merged memory carries a flag or a relation; look for evidence of either.
const flagged = rows.filter((row) => String(row.title).length > 0 && /merge|same as/i.test(String(row.body))).length;
console.log(`\nmemories whose body mentions merging: ${flagged}`);
console.log('duplicates.js exists in the repo; whether any write path calls it is a code question, not a data one.');

// ---------------------------------------------------------------- composition

/**
 * Classify by what the statement *does*, not by its `kind` field.
 *
 * `kind` is chosen by the extractor and is mostly noise — a rule and a lesson both come back as "rule". What
 * matters is whether the sentence tells you something about the world or only that someone asked for something.
 */
const INSTRUCTION = /^(改成|改为|不要|须|必须|禁止|允许|应当|应该|需要|保留|新增|删除|统一|去掉|加上|调整|修复|确保)/;
const LESSON = /(踩|坑|教训|原因|根因|因为|导致|结果|实测|验证|证据|发现|之前|曾经|以前|失败|报错)/;
const FACT = /(是|为|有|位于|存放|地址|端口|路径|版本|文件|目录|命令)/;

const buckets = { instruction: [], lesson: [], fact: [], other: [] };
for (const row of rows) {
  const text = `${row.title} ${row.body}`;
  if (LESSON.test(text)) buckets.lesson.push(row);
  else if (INSTRUCTION.test(String(row.title))) buckets.instruction.push(row);
  else if (FACT.test(text)) buckets.fact.push(row);
  else buckets.other.push(row);
}

console.log('\ncomposition by what the sentence does:');
for (const [name, list] of Object.entries(buckets)) {
  console.log(`  ${name.padEnd(12)} ${String(list.length).padStart(3)} (${((list.length / rows.length) * 100).toFixed(0)}%)`);
}

console.log('\nsample of each:');
for (const [name, list] of Object.entries(buckets)) {
  if (list.length === 0) continue;
  console.log(`  ${name}:`);
  for (const row of list.slice(0, 3)) console.log(`    - ${row.title.slice(0, 60)}`);
}

// Does any memory describe a decision, a mistake, or a change of mind? Those are what make memory useful later.
const META = /(决定|改成|推翻|放弃|选择|改为|不再|以前是|原来是)/;
const meta = rows.filter((row) => META.test(`${row.title} ${row.body}`));
console.log(`\nmemories that record a decision or a reversal: ${meta.length}`);
db.close();

/**
 * Write a human-readable export of the store into a snapshot directory.
 *
 * The binary snapshot is what restores; this is what a person reads while discussing what the memory actually
 * contains. Both are produced from the same moment so they cannot disagree about counts.
 *
 * Read-only against the store.
 *
 * Usage: node scripts/diag/snapshot-export.mjs <snapshot-dir>
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const dir = process.argv[2];
if (typeof dir !== 'string' || dir === '') {
  console.error('usage: node snapshot-export.mjs <snapshot-dir>');
  process.exit(2);
}

const db = new DatabaseSync(join(dir, 'memory.db'), { readOnly: true });

const rows = db
  .prepare(
    `SELECT m.id, m.kind, m.applies, m.importance, m.pinned, m.compact_level, m.title, m.body,
            m.when_condition, h.status, u.p_base, u.mu_base,
            COALESCE(u.inject_count, 0) AS injections
       FROM memory m
       JOIN memory_head h ON h.ord = m.ord
       LEFT JOIN memory_usage u ON u.id = m.id
      WHERE m.valid_to IS NULL
      ORDER BY h.status, m.compact_level DESC, m.title`,
  )
  .all();

const muNow = Number(db.prepare("SELECT value FROM meta WHERE key = 'mu_now'").get()?.value ?? 0);
const R = 400;

const positionOf = (row) => {
  if (row.p_base === null || row.mu_base === null) return null;
  return Number(row.p_base) - (muNow - Number(row.mu_base));
};
const regionOf = (p) => {
  if (p === null) return 'unknown';
  if (p >= 0.6 * R) return 'entrance';
  if (p >= 0.05 * R) return 'digesting';
  if (p >= -0.6 * R) return 'habitat/compressing';
  return 'forgotten';
};

const groups = new Map();
for (const row of rows) {
  const key = row.status;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}

const lines = [];
lines.push('# dsh-loci memory snapshot');
lines.push('');
lines.push(`Taken ${new Date().toISOString()} · μ ${muNow.toFixed(1)} · R ${R} · ${rows.length} live rows`);
lines.push('');
lines.push('Position is `p = p_base − (μ_now − mu_base)`. `L` is the compaction level: 0 untouched, 2 core, 3 mote.');
lines.push('');

for (const [status, list] of groups) {
  lines.push(`## ${status} (${list.length})`);
  lines.push('');
  for (const row of list) {
    const p = positionOf(row);
    const pText = p === null ? 'no anchor' : `${Math.round(p)} μ`;
    lines.push(
      `### ${row.title}`,
      '',
      `- ${row.kind} · applies=${row.applies} · importance=${row.importance}` +
        `${row.pinned === 1 ? ' · pinned' : ''} · ${pText} (${regionOf(p)}) · injected ${row.injections}× · L${row.compact_level}`,
      `- id \`${row.id}\``,
    );
    if (row.when_condition) lines.push(`- when: ${row.when_condition}`);
    lines.push('', '```text', String(row.body ?? ''), '```', '');
  }
}

const out = join(dir, 'MEMORY.md');
writeFileSync(out, `${lines.join('\n')}\n`, 'utf8');
console.log(`wrote ${out}`);
console.log(`rows ${rows.length} · groups ${[...groups].map(([k, v]) => `${k}:${v.length}`).join(' ')}`);
db.close();

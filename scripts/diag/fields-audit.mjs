// Cross-check the field inventory against the real schema, so the doc cannot quietly list a field that does not
// exist or omit one that does.
//
// The doc claims to enumerate **one memory row** plus the two side tables it hangs off. So the audit scope is the
// `memory` table, and separately the `memory_usage` / `memory_edge` columns it names — not every column of every
// table in the database, which would make the check noisy enough to ignore.
import { readFileSync } from 'node:fs';

const schema = readFileSync('src/host/store/schema.js', 'utf8');
const doc = readFileSync('docs/MEMORY-FIELDS.md', 'utf8');

/** Columns of one `CREATE TABLE` block. */
const tableColumns = (name) => {
  const start = schema.indexOf(`CREATE TABLE IF NOT EXISTS ${name} (`);
  if (start < 0) throw new Error(`table not found in schema: ${name}`);
  const end = schema.indexOf(');', start);
  return [...schema.slice(start, end).matchAll(/^\s{2}([a-z_]+)\s+[A-Z]/gm)].map((match) => match[1]);
};

const memoryColumns = new Set(tableColumns('memory'));
const usageColumns = tableColumns('memory_usage');
const edgeColumns = tableColumns('memory_edge');

// Backtick-quoted identifiers in the doc.
const mentioned = new Set();
for (const match of doc.matchAll(/`([a-z][a-z0-9_]*)`/g)) mentioned.add(match[1]);

// Proposed in §12 but not yet in the schema, by design.
const proposed = new Set(['source_session_title', 'hit_sessions']);

// Not columns: computed values, table names, tool names, enum members used in prose.
const notColumns = new Set([
  'drift',
  'hit_workspaces',
  'source_ref',
  'ord',
  'mu_now',
  'memory_fts',
  'token_stat',
  'memory_edge',
  'memory_usage',
  'memory_head',
  'loci_revise',
  'loci_graduate',
  'loci_recall',
  'loci_record',
  'loci_get',
  'workspace',
  'project',
  'session',
  'global',
  'hard',
  'soft',
  'advisory',
  'candidate',
  'verified',
  'disputed',
  'superseded',
  'deleted',
  'always',
  'topic',
  'wording',
  'claim',
  'reversal',
  'episode',
  'boundary',
  'procedure',
  'user',
  'tool',
  'extracted',
  'src',
  'dst',
  'relation',
  'supersedes',
  'contradicts',
]);

// Side tables belong to the inventory as well: §7 and §8 describe them.
const sideTable = new Set([...usageColumns, ...edgeColumns]);

const phantom = [...mentioned].filter(
  (name) =>
    !memoryColumns.has(name) &&
    !sideTable.has(name) &&
    !proposed.has(name) &&
    !notColumns.has(name) &&
    name.includes('_'),
);
const uncovered = [...memoryColumns].filter((column) => !mentioned.has(column));

// `mu_now` is the clock itself, not a stored column on any row.
const sidePhantom = [...mentioned].filter(
  (name) => name.startsWith('mu_') && name !== 'mu_now' && !memoryColumns.has(name) && !sideTable.has(name),
);

console.log(`memory columns: ${memoryColumns.size} · usage: ${usageColumns.length} · edge: ${edgeColumns.length}`);
console.log(`doc identifiers: ${mentioned.size}`);
console.log('');
console.log(`phantom (doc names it, the memory row has no such column, not proposed): ${phantom.join(' ') || '(none)'}`);
console.log(`uncovered (memory row has it, doc never names it): ${uncovered.join(' ') || '(none)'}`);
console.log(`side-table phantom (mu_* named in doc but absent from the usage row): ${sidePhantom.join(' ') || '(none)'}`);

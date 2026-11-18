// What did the extractor actually store for one memory — the quote, the claim, and the flags?
//
// The quote gate is supposed to make a memory traceable to something the user said. This checks whether that
// guarantee covers the *claim* or only the *quote*.
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';

const snapshots = join(process.env.USERPROFILE, '.dsh', 'memory', 'loci', 'snapshots');
import { readdirSync, statSync } from 'node:fs';
const newest = readdirSync(snapshots)
  .map((name) => join(snapshots, name))
  .filter((path) => statSync(path).isDirectory())
  .sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0];

const db = new DatabaseSync(join(newest, 'memory.db'), { readOnly: true });
const id = process.argv[2] ?? 'm_01M7P5SXGD6237QVV0WC';

const rows = db
  .prepare(
    `SELECT m.ord, m.revision, m.id, m.title, m.body, m.kind, m.applies, m.status, m.trust_source, m.flags,
            m.evidence, m.created_at, m.source_session, h.status AS head_status
       FROM memory m LEFT JOIN memory_head h ON h.ord = m.ord
      WHERE m.id = ? ORDER BY m.revision`,
  )
  .all(id);

if (rows.length === 0) {
  console.log('not found:', id);
  process.exit(1);
}

for (const row of rows) {
  const evidence = (() => {
    try {
      return JSON.parse(row.evidence ?? '{}');
    } catch {
      return { unparsed: row.evidence };
    }
  })();
  console.log(`\n--- revision ${row.revision} ${row.head_status === null ? '(not current)' : '(current)'} ---`);
  console.log('title      :', JSON.stringify(row.title));
  console.log('body       :', JSON.stringify(row.body));
  console.log('kind/applies/status:', row.kind, '/', row.applies, '/', row.head_status ?? row.status);
  console.log('trust      :', row.trust_source);
  console.log('flags      :', row.flags);
  console.log('created    :', new Date(Number(row.created_at)).toISOString());
  console.log('session    :', row.source_session);
  console.log('evidence   :', JSON.stringify(evidence, null, 2));

  const quote = evidence.quote;
  if (typeof quote === 'string') {
    const body = String(row.body ?? '');
    console.log('\nquote is verbatim in the body?      ', body.includes(quote));
    console.log('title shares words with the quote?  ',
      String(row.title).split(/[，。、；\s]+/).filter((word) => word.length >= 2 && quote.includes(word)).join(' / ') || '(none)');
  }
}
db.close();

// Stopgap: give the installed 7.2.0 build the same `id` the published 7.2.1 uses.
//
// The proper install is blocked by an unrelated broken dependency in the profile (`dsh-ustc-quota@1.2.0` is not
// on npm). Meanwhile the defect keeps writing unrecoverable session events. This applies the two-line equivalent
// of the fix to the installed copy so the damage stops now; it is replaced by the real 7.2.1 install as soon as
// the dependency is fixed.
import { readFileSync, writeFileSync } from 'node:fs';

const path = `${process.env.USERPROFILE}\\.dsh\\profiles\\desktop\\node_modules\\dsh-loci\\src\\host\\index.js`;
let source = readFileSync(path, 'utf8');

const BARE = "{ role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }";
const FIXED = "{ id: 'loci-recall-' + randomUUID(), role: 'user', source: { kind: 'user' }, content: [{ type: 'text', text }] }";

if (source.includes(FIXED)) {
  console.log('already patched');
  process.exit(0);
}
if (!source.includes(BARE)) {
  console.error('target literal not found — the installed build is not the one this patch expects');
  process.exit(1);
}

source = source.replace(BARE, FIXED);

const IMPORT_ANCHOR = "import { cfg, effectiveConfig } from './config.js';";
if (!source.includes("import { randomUUID } from 'node:crypto';")) {
  source = source.replace(IMPORT_ANCHOR, `import { randomUUID } from 'node:crypto';\n${IMPORT_ANCHOR}`);
}

writeFileSync(path, source, 'utf8');
console.log('patched:', source.includes(FIXED));
console.log('import present:', source.includes("import { randomUUID } from 'node:crypto';"));

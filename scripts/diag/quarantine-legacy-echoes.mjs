#!/usr/bin/env node
/**
 * RETIRED (8.6.55, round 97) — quarantine-legacy-echoes.
 *
 * This one-off diagnostic was written for the pre-v20 schema (memory_head.status / verified rows, title prefixes
 * "- m_..." / "m_...") and for store.setTrust(), a method removed when trust grades became lifecycle states.
 * It has not been runnable for many releases, but running it still opened the default memory root read-only and its
 * --apply flag promised a write it could no longer perform correctly. It is kept only so old links resolve and now
 * refuses to run: it imports nothing, opens no store, and reads or writes no data (live or otherwise).
 *
 * What to use instead (current tools, none of them triggered by this script):
 *   - read-only inspection: `loci doctor` / the MCP doctor tool (lists entries needing attention, including
 *     quarantined instruction-like / index-echo entries; never injects them);
 *   - release a specific reviewed entry: `loci release-quarantine` (writes an audit line, removes only the
 *     quarantine flags for that revision);
 *   - export / forget / delete: the normal CLI or MCP tools, with their own audit trail.
 *
 * Usage: node scripts/diag/quarantine-legacy-echoes.mjs   (prints this notice and exits 2)
 */
console.error('RETIRED: scripts/diag/quarantine-legacy-echoes.mjs targeted the pre-v20 schema and store.setTrust(), which no longer exist.');
console.error('It is now an inert notice: no store was opened and nothing was read or changed.');
console.error('Use `loci doctor` (read-only) to inspect entries needing attention, or `loci release-quarantine` for a reviewed entry.');
process.exit(2);

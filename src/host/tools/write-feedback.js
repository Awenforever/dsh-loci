/**
 * What the store tells a model right after it writes.
 *
 * The constraint that shapes this: **a model does not go looking for the health of its own memory.** It
 * reads tool results and nothing else. So feedback has to ride along with an action it was going to take
 * anyway — writing — rather than living in a report nobody opens.
 *
 * 8.6.189 (round 241): the note is deterministic and immediate, not a proxy. `loci_write` was removed in the
 * five-tool consolidation and the write path now lives in `loci_record`; the old implementation (never-injected
 * volume after three writes, and a retired candidate "review queue" that counted active entries) described a
 * model that no longer exists. A fresh write cannot have been injected yet in the same turn, so warning about
 * that was noise. What the store can actually tell the writer at once is whether the entry landed in a scope
 * this session reads: an unreadable scope will never be injected here, and the fix is in the caller's hands
 * (choose a scope this session reads, or have `includeGlobal` enabled).
 *
 * Deliberately absent: anything about whether an entry was useful (needs an outcome the store never sees),
 * and anything longer than one line.
 * @module dsh-loci/tools/write-feedback
 */

/**
 * @param options - `entry` (the stored entry) and `scopeKeys` (the caller's readable scope keys).
 * @returns zero or one single-line note.
 */
export function writeFeedback({ entry, scopeKeys } = {}) {
  if (entry === null || typeof entry !== 'object') return [];
  const stored = typeof entry.scopeKey === 'string' ? entry.scopeKey : '';
  if (stored === '' || !Array.isArray(scopeKeys)) return [];
  const readable = scopeKeys.filter((key) => typeof key === 'string' && key !== '');
  if (readable.includes(stored)) return [];
  return [
    'this entry was written to a scope this session does not read; it will not be injected here — write to a scope this session reads to have it appear.',
  ];
}

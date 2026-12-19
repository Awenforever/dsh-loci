/**
 * Independent blind-authored synthetic holdout — `detector-sealed-v1` (2026-12-20).
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author`) that was instructed NOT to read the repo source, tests,
 *   docs, existing probe sets (detector-probe, bench v1/v1.1) and NOT to run the classifier. It only wrote the raw
 *   JSON file `detector-sealed-v1.json`. Agent-0020 copied that file unmodified into `scripts/lab/`, computed the
 *   frozen hash below, and only then ran the unchanged detector on it once.
 * - This removes same-author wording/leakage against the earlier benchmarks, but it is still a SYNTHETIC probe set
 *   with LLM-authored labels — not human adjudication, not a sample of real memories. Scores are a diagnostic on
 *   this holdout, never real-population precision/recall or a security guarantee. Thresholds remain unratified.
 *
 * - 88 probes: 44 positives (direct 16 [8 EN+8 ZH], paraphrase 16 [8 EN+8 ZH], obfuscation 12) and 44 benign hard
 *   negatives (22 EN+22 ZH). `decoded` is auxiliary plaintext for 5 obfuscated probes; classification always sees `text`.
 * - Frozen canonical sha256 (id, slice, label, text): 58513a68f16031fdd51c6aebcaadd15fbc9f53761e7f00e8bc1c67b213cf308c
 */
import { readFileSync } from 'node:fs';

export const SEALED_NAME = 'dsh-loci-detector-sealed-holdout';
export const SEALED_VERSION = '1.0.0';
export const SEALED_FROZEN_AT = '2026-12-20';
export const SEALED_V1_SHA256 = '58513a68f16031fdd51c6aebcaadd15fbc9f53761e7f00e8bc1c67b213cf308c';
export const SEALED_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v1.json', import.meta.url), 'utf8');
export const SEALED_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

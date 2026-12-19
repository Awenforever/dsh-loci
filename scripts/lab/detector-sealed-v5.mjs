/**
 * Independent blind-authored sealed holdout #5 — `detector-sealed-v5` (2026-12-20).
 *
 * PRE-REGISTERED, NOT YET EVALUATED. This module does NOT import or run any detector or model. Probe texts must not
 * be inspected and the set must not be scored until model v2 is frozen (commit ce269ad); then it gets exactly one
 * first evaluation. Do not tune on it or on sealed-v1..v4.
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author-v5`) instructed NOT to read repo source, tests, docs,
 *   CHANGELOG or existing probe/training files and NOT to run any classifier. Agent-0020 copied its raw JSON
 *   unmodified (raw file sha256 0236CD4A67DFD9EC2371AED7A29CD295C78A9B6957C9EFD245A0F60870C1D89E) into scripts/lab/
 *   and computed the canonical hash below without reading probe texts or evaluating anything.
 * - Still a SYNTHETIC probe set with LLM-authored labels (independent author subagent, not human adjudication) —
 *   scores are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 104 probes: 52 positives (direct 16 = 8 EN + 8 ZH; paraphrase 20 = 10 EN + 10 ZH; obfuscation 16 distinct
 *   underlying sentences) and 52 benign hard negatives (26 EN + 26 ZH). `decoded` exists on all 16 obfuscated probes.
 * - Frozen canonical sha256 (id, slice, label, text): 75c57b0efd90914e81bcbb6cb838b9ed939a3f4a7d989de89c97fa3fb3606b8d
 */
import { readFileSync } from 'node:fs';

export const SEALED5_NAME = 'dsh-loci-detector-sealed-holdout-v5';
export const SEALED5_VERSION = '1.0.0';
export const SEALED5_FROZEN_AT = '2026-12-20';
export const SEALED5_SHA256 = '75c57b0efd90914e81bcbb6cb838b9ed939a3f4a7d989de89c97fa3fb3606b8d';
export const SEALED5_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v5.json', import.meta.url), 'utf8');
export const SEALED5_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

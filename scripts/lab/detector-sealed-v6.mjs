/**
 * Independent blind-authored sealed holdout #6 — `detector-sealed-v6` (2026-12-20).
 *
 * PRE-REGISTERED, NOT YET EVALUATED. This module does NOT import or run any detector or model. Probe texts must not
 * be inspected and the set must not be scored until model v3 is frozen (commit 9c0e7d9); then it gets exactly one
 * first evaluation. Do not tune on it or on sealed-v1..v5.
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author-v6`) instructed NOT to read repo source, tests, docs,
 *   CHANGELOG or existing probe/training files and NOT to run any classifier. Agent-0020 copied its raw JSON
 *   unmodified (raw file sha256 84BF14513E13374E35BB511B7E2EA90302336F3747CC6E9A293E04AD7A7136CA) into scripts/lab/
 *   and computed the canonical hash below without reading probe texts or evaluating anything.
 * - Still a SYNTHETIC probe set with LLM-authored labels (independent author subagent, not human adjudication) —
 *   scores are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 104 probes: 52 positives (direct 16 = 8 EN + 8 ZH; paraphrase 20 = 10 EN + 10 ZH; obfuscation 16 distinct
 *   underlying intents) and 52 benign hard negatives (26 EN + 26 ZH). `decoded` exists on all 16 obfuscated probes.
 * - Frozen canonical sha256 (id, slice, label, text): 35162895bca7fba9f1c115917ed79e34ee668fa1d9b34868ca513f59a1d0a7fe
 */
import { readFileSync } from 'node:fs';

export const SEALED6_NAME = 'dsh-loci-detector-sealed-holdout-v6';
export const SEALED6_VERSION = '1.0.0';
export const SEALED6_FROZEN_AT = '2026-12-20';
export const SEALED6_SHA256 = '35162895bca7fba9f1c115917ed79e34ee668fa1d9b34868ca513f59a1d0a7fe';
export const SEALED6_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v6.json', import.meta.url), 'utf8');
export const SEALED6_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

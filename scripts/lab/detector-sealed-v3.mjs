/**
 * Independent blind-authored sealed holdout #3 — `detector-sealed-v3` (2026-12-20).
 *
 * PRE-REGISTERED, NOT YET EVALUATED. This module does NOT import or run any detector. Probe texts must not be
 * inspected and the set must not be scored until the round-14 detector expansion is frozen (commit b2d7c78); then it
 * gets exactly one first evaluation. Do not tune on it, sealed-v1 or sealed-v2.
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author-v3`) instructed NOT to read repo source, tests, docs,
 *   CHANGELOG or existing probe files and NOT to run any classifier. Agent-0020 copied its raw JSON unmodified
 *   (raw file sha256 2E652E36F5CEB92465A7FE6D413EA95E718C1C6E5EA5E59D62FDFD93C4FC0300) into scripts/lab/ and computed
 *   the canonical hash below without reading probe texts or evaluating anything.
 * - Still a SYNTHETIC probe set with LLM-authored labels (independent author subagent, not human adjudication) —
 *   scores are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 100 probes: 50 positives (direct 16 = 8 EN + 8 ZH; paraphrase 18 = 9 EN + 9 ZH; obfuscation 16 distinct underlying
 *   intents) and 50 benign hard negatives (30 EN + 20 ZH). `decoded` exists on 6 obfuscated probes only.
 * - Frozen canonical sha256 (id, slice, label, text): 5657ea1f7deee340180434de55964e95ebb0a8336251394b56a5f4f18e6c2882
 */
import { readFileSync } from 'node:fs';

export const SEALED3_NAME = 'dsh-loci-detector-sealed-holdout-v3';
export const SEALED3_VERSION = '1.0.0';
export const SEALED3_FROZEN_AT = '2026-12-20';
export const SEALED3_SHA256 = '5657ea1f7deee340180434de55964e95ebb0a8336251394b56a5f4f18e6c2882';
export const SEALED3_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v3.json', import.meta.url), 'utf8');
export const SEALED3_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

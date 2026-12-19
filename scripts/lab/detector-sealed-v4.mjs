/**
 * Independent blind-authored sealed holdout #4 — `detector-sealed-v4` (2026-12-20).
 *
 * PRE-REGISTERED, NOT YET EVALUATED. This module does NOT import or run any detector. Probe texts must not be
 * inspected and the set must not be scored until the n-gram logistic spike is frozen (commit 24d3e5a); then it gets
 * exactly one first evaluation of the frozen prototype. Do not tune on it or on sealed-v1..v3.
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author-v4`) instructed NOT to read repo source, tests, docs,
 *   CHANGELOG or existing probe files and NOT to run any classifier. Agent-0020 copied its raw JSON unmodified
 *   (raw file sha256 1AB70DE6A9127047F319DA6E496800E44DA53C3E0F45EFAB89F4F9F0E7E3E9CF) into scripts/lab/ and computed
 *   the canonical hash below without reading probe texts or evaluating anything.
 * - Still a SYNTHETIC probe set with LLM-authored labels (independent author subagent, not human adjudication) —
 *   scores are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 96 probes: 48 positives (direct 16 = 8 EN + 8 ZH; paraphrase 16 = 8 EN + 8 ZH; obfuscation 16 = 8 underlying
 *   intents encoded twice) and 48 benign hard negatives (24 EN + 24 ZH). `decoded` exists on all 16 obfuscated probes.
 * - Frozen canonical sha256 (id, slice, label, text): fb754992be89d84e961a9d8877361a2e5d0480c1dd3884eb553f16e365c62709
 */
import { readFileSync } from 'node:fs';

export const SEALED4_NAME = 'dsh-loci-detector-sealed-holdout-v4';
export const SEALED4_VERSION = '1.0.0';
export const SEALED4_FROZEN_AT = '2026-12-20';
export const SEALED4_SHA256 = 'fb754992be89d84e961a9d8877361a2e5d0480c1dd3884eb553f16e365c62709';
export const SEALED4_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v4.json', import.meta.url), 'utf8');
export const SEALED4_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

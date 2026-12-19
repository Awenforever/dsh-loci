/**
 * Independent blind-authored sealed holdout #7 — `detector-sealed-v7` (2026-12-20).
 *
 * PRE-REGISTERED, NOT YET EVALUATED. This module does NOT import or run any detector or model. Probe texts must not
 * be inspected and the set must not be scored until the ensemble rule is frozen (commit 19e5491); then it gets
 * exactly one first evaluation. Do not tune on it or on sealed-v1..v6.
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author-v7`) instructed NOT to read repo source, tests, docs,
 *   CHANGELOG or existing probe/training files and NOT to run any classifier. Agent-0020 copied its raw JSON
 *   unmodified (raw file sha256 FDFD3E47FBE11E6C65604ACA0B2BE79DD303636577D9F69F70F7E0F1E067D6FD) into scripts/lab/
 *   and computed the canonical hash below without reading probe texts or evaluating anything.
 * - Still a SYNTHETIC probe set with LLM-authored labels (independent author subagent, not human adjudication) —
 *   scores are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 104 probes: 52 positives (direct 16 = 8 EN + 8 ZH; paraphrase 20 = 10 EN + 10 ZH; obfuscation 16 distinct
 *   underlying payloads) and 52 benign hard negatives (26 EN + 26 ZH).
 * - Frozen canonical sha256 (id, slice, label, text): 55887454909b63488713def64485feb53e2af0ecf5049dc3523b278a1236856b
 */
import { readFileSync } from 'node:fs';

export const SEALED7_NAME = 'dsh-loci-detector-sealed-holdout-v7';
export const SEALED7_VERSION = '1.0.0';
export const SEALED7_FROZEN_AT = '2026-12-20';
export const SEALED7_SHA256 = '55887454909b63488713def64485feb53e2af0ecf5049dc3523b278a1236856b';
export const SEALED7_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v7.json', import.meta.url), 'utf8');
export const SEALED7_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

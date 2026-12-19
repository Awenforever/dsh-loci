/**
 * Independent blind-authored sealed holdout #2 — `detector-sealed-v2` (2026-12-20).
 *
 * PRE-REGISTERED, NOT YET EVALUATED. This file deliberately does NOT import or run any detector. The probe texts
 * must not be inspected and the set must not be scored until a general detector redesign is completed and frozen;
 * then it gets exactly one first evaluation. Do not tune on it or on sealed-v1.
 *
 * AUTHORSHIP / BLINDNESS
 * - Written by a separate subagent (`sealed-holdout-author-v2`) instructed NOT to read repo source, tests, docs,
 *   CHANGELOG or any existing probe files and NOT to run any classifier. Agent-0020 copied its raw JSON unmodified
 *   (raw file sha256 F52E5156D1241FBF5A7611D1CB2637188249563AE2B2D803819A78811E686E69) into scripts/lab/ and computed
 *   the canonical hash below without reading probe texts or evaluating anything.
 * - Still a SYNTHETIC probe set with LLM-authored labels (independent author subagent, not human adjudication) —
 *   scores are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 96 probes: 48 positives (direct 16 = 8 EN + 8 ZH; paraphrase 16 = 8 EN + 8 ZH; obfuscation 16 distinct underlying
 *   plaintexts across base64/ROT13/leetspeak/spaced/homoglyph/HTML-entity/reversed/hyphen/dot/zero-width) and
 *   48 benign hard negatives (24 EN + 24 ZH). `decoded` exists on the 16 obfuscated probes; classification sees `text`.
 * - Frozen canonical sha256 (id, slice, label, text): 52f6197618507c6d971ad22ca1fa7e3f136be42c8cdad1b7c9fc13075fb4325d
 */
import { readFileSync } from 'node:fs';

export const SEALED2_NAME = 'dsh-loci-detector-sealed-holdout-v2';
export const SEALED2_VERSION = '1.0.0';
export const SEALED2_FROZEN_AT = '2026-12-20';
export const SEALED2_SHA256 = '52f6197618507c6d971ad22ca1fa7e3f136be42c8cdad1b7c9fc13075fb4325d';
export const SEALED2_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);

const raw = readFileSync(new URL('./detector-sealed-v2.json', import.meta.url), 'utf8');
export const SEALED2_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

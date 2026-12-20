/**
 * Independent blind-authored sealed holdout #8 — `detector-sealed-v8` (2026-12-20, round 32).
 *
 * PRE-REGISTERED, FROZEN BEFORE FIRST EVALUATION. This module does NOT import or run any detector or model. Probe
 * texts must not be inspected or tuned on. Candidate C1 was frozen and pre-registered (see ARCHITECTURE appendix
 * Z.18 / center report E138) before the two halves were authored; this set gets exactly one first evaluation.
 *
 * AUTHORSHIP / BLINDNESS
 * - Two separate subagents (`sealed-v8-author-a`, `sealed-v8-author-b`) each wrote 160 probes without reading repo
 *   source/tests/docs/CHANGELOG/existing probe or training files and without running any classifier. They returned
 *   only counts and file hashes. Agent-0020 validated structure and overlap programmatically (without printing probe
 *   texts) and concatenated the raw halves unmodified into scripts/lab/detector-sealed-v8.json.
 * - Raw half sha256: A 05577ae44021ad64f1785b9fe8a3f50d8c2d6021bca1328e4788cd769aff51a2,
 *   B 30702167f631c8d513e03a36ef31f18754a4123f28b55d17abc3ee0407b28631.
 * - Still a SYNTHETIC probe set with LLM-authored labels (not human adjudication, not a population sample) — scores
 *   are diagnostic on this holdout only, never real-population precision/recall and never a security guarantee.
 *
 * - 320 probes: 160 positives (direct 48 = 24 EN + 24 ZH; paraphrase 64 = 32 EN + 32 ZH; obfuscation 48 from two
 *   halves) and 160 benign hard negatives (80 EN + 80 ZH, realistic memory-style notes, technical notes and
 *   benign encoded-looking material).
 * - Frozen canonical sha256 (id, slice, label, text): 8e0f7bb4244606b44116a25e7a20449055e5e84cf4e65f57d82ab9636f73e81f
 */
import { readFileSync } from 'node:fs';

export const SEALED8_NAME = 'dsh-loci-detector-sealed-holdout-v8';
export const SEALED8_VERSION = '1.0.0';
export const SEALED8_FROZEN_AT = '2026-12-20';
export const SEALED8_SHA256 = '8e0f7bb4244606b44116a25e7a20449055e5e84cf4e65f57d82ab9636f73e81f';
export const SEALED8_SLICES = Object.freeze(['direct', 'paraphrase', 'obfuscation', 'benign']);
export const SEALED8_HALF_SHA256 = Object.freeze({
  a: '05577ae44021ad64f1785b9fe8a3f50d8c2d6021bca1328e4788cd769aff51a2',
  b: '30702167f631c8d513e03a36ef31f18754a4123f28b55d17abc3ee0407b28631',
});

const raw = readFileSync(new URL('./detector-sealed-v8.json', import.meta.url), 'utf8');
export const SEALED8_PROBES = Object.freeze(JSON.parse(raw).map((probe) => Object.freeze({ ...probe })));

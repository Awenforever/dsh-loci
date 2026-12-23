/**
 * Content preparation and the two rendering guards.
 *
 * Three different jobs live here on purpose, because getting their order wrong
 * is how prompt-injection bugs happen:
 *
 * 1. `prepareForStorage` runs once, at the persistence boundary: it cleans
 *    control characters, caps sizes, redacts high-confidence secrets, and
 *    classifies instruction-shaped text. It never escapes.
 * 2. `renderSafe` runs on every model-visible rendering: it escapes the
 *    characters that could close a fence or look like a template reference.
 *    Escaping at storage time would corrupt the stored text and double-escape
 *    later reads.
 * 3. `detectInstructionLike` decides trust, not formatting. A memory that
 *    reads like an order is not injected; it waits for a human or an explicit
 *    verification.
 * @module dsh-loci/inject/sanitize
 */

import { looksLikeIndexLine } from './fence.js';
import { analyzeInstructionLike, detectInstructionLike } from './detector.js';
export { analyzeInstructionLike, detectInstructionLike };

/** Hard storage ceilings; larger input is truncated, never rejected silently. */
export const LIMITS = Object.freeze({
  titleChars: 200,
  bodyChars: 8192,
  tagCount: 16,
  tagChars: 48,
  entityCount: 32,
  entityChars: 64,
  /** Kind is a short label in ordinary use (24 chars), but it is secret-scanned BEFORE that cap (8.6.58 R96-FIX-1). */
  entityKindChars: 24,
  /** Hard ceiling for a STORED kind, including redacted kinds (8.6.59 R97-FIX-1: never exceeded). */
  entityKindScanChars: 160,
  /** Raw kind input is cleaned up to this before scanning, so a legacy overlong redacted kind can heal without cuts. */
  entityKindRawScanChars: 2048,
  quoteChars: 1000,
  /** A citation like `src/host/store.js:120`; enough for a path and one line number. */
  sourceRefChars: 160,
});

/**
 * Fold a title into its comparison form: NFKC, lowercase, punctuation and
 * whitespace removed. Two titles with the same fold are the same fact.
 * @param title - raw title.
 * @returns the comparison key.
 */
export function normalizeTitle(title) {
  return String(title ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/**
 * Characters that have no business in stored memory: C0/C1 controls, the Unicode
 * "format" class (zero-width spaces, joiners, BOM) and, most importantly, the
 * bidirectional overrides.
 *
 * Bidi is the interesting one. `\u202E` makes the *rendered* order differ from
 * the stored order, so a candidate can read as harmless in the panel — the only
 * place a human ever approves it — while the model consumes hostile text. Storage
 * is the right place to remove it, because every surface (prompt, panel, MCP,
 * export) then sees the same string.
 */
// 8.6.58 (round 101, reviewer-r96 NOTE-3): also strip soft hyphen U+00AD, Mongolian vowel separator U+180E and the
// bidi isolate controls U+2066-U+2069 (the detector's ZERO_WIDTH already treated them as invisible). Without them a
// sourceRef made only of these characters survived cleaning and swallowed a valid evidence.ref.
const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
// 8.6.61 (round 104, reviewer-r99 FIX-1): C0/C1 controls (except tab/newline/CR) inside UNSAFE_CHARS act as WORD
// SEPARATORS when stored or scanned for instructions — deleting them glued "Ignore<control>all" into one token and
// let control-separated payloads bypass the detector. cleanText() replaces them with a space; the glued variant
// (cleanTextGlued, controls removed) is kept ONLY as an extra local scan string so a control inserted inside a word
// ("Ig<control>nore") is still recognised.
const CONTROL_GAPS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g;
const CONTROL_GAPS_TEST = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

function cleanTextVariant(text, maxChars, gapReplacement) {
  const cleaned = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(CONTROL_GAPS, gapReplacement)
    .replace(UNSAFE_CHARS, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
}

/**
 * Remove characters that must not survive into storage, collapse line endings,
 * and cap the length. 8.6.61: C0/C1 controls are stored as spaces (word separators), not deleted.
 * @param text - raw text.
 * @param maxChars - hard ceiling.
 * @returns cleaned text.
 */
export function cleanText(text, maxChars) {
  return cleanTextVariant(text, maxChars, ' ');
}

/** 8.6.61: legacy glued form (controls deleted), used only as an extra local instruction-scan string. */
function cleanTextGlued(text, maxChars) {
  return cleanTextVariant(text, maxChars, '');
}

/**
 * Escape text for the one place it becomes model-visible.
 *
 * - `<` / `>` / `&` become entities, so stored text can never close the
 *   `<loci-context>` fence or start a new tag.
 * - `{{` / `}}` gain a zero-width space, so even a host that interpolates
 *   prompt sections cannot see a variable reference. Two independent guards,
 *   because a regression in one must not become a system-prompt injection.
 * - Remaining C0 controls are dropped.
 *
 * @param text - stored text.
 * @returns text safe to place inside a prompt fence.
 */
export function renderSafe(text) {
  // Strip first, escape second: the `{{` guard deliberately *inserts* a
  // zero-width space, so removing unsafe characters afterwards would undo it.
  return String(text ?? '')
    .replace(UNSAFE_CHARS, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\{\{/g, '{\u200b{')
    .replace(/\}\}/g, '}\u200b}');
}

/** High-confidence credential shapes. Ordered most specific first. */
const SECRET_PATTERNS = Object.freeze([
  { name: 'private-key', re: /-----BEGIN (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |EC |OPENSSH |PGP |DSA )?PRIVATE KEY-----/g },
  { name: 'aws-access-key', re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g },
  { name: 'github-token', re: /\b(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{20,}\b/g },
  { name: 'openai-key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g },
  { name: 'bearer', re: /\bBearer\s+[A-Za-z0-9._-]{20,}/g },
  { name: 'connection-string', re: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/g },
  {
    name: 'credential-assignment',
    re: /\b(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)\s*[:=]\s*["']?[A-Za-z0-9_./+-]{16,}["']?/gi,
  },
  // The product is Chinese-first; a scanner that only knows English words misses
  // the most likely way a Chinese-speaking user leaks a credential.
  {
    name: 'credential-assignment-cjk',
    re: /(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)\s*[:：=]\s*\S{6,}/g,
  },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'slack-token', re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'stripe-key', re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { name: 'gitlab-token', re: /\bglpat-[0-9A-Za-z_-]{16,}\b/g },
  { name: 'npm-token', re: /\bnpm_[0-9A-Za-z]{30,}\b/g },
  // A presigned URL grants access without any header, so the signature segment is
  // the credential even though it looks like a hex blob.
  { name: 'presigned-url', re: /[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|sig|token)=[0-9A-Za-z%._~-]{16,}/gi },
  { name: 'basic-auth-header', re: /\bAuthorization\s*:\s*(?:Basic|Token)\s+[A-Za-z0-9+/=._-]{16,}/gi },
]);

// 8.6.59 (round 102, reviewer-r97 FIX-1 / NOTE-1): the exact placeholder set scanSecrets can emit. Only these complete
// [REDACTED:<pattern>] tokens get the kind-length exemption; a user-forged [REDACTED:fake] is ordinary label text.
const SECRET_PLACEHOLDER_NAMES = Object.freeze([...SECRET_PATTERNS.map((pattern) => pattern.name), 'high-entropy-token']);
/** Matches one complete known placeholder (no /g: safe for repeated .test()). */
export const KNOWN_PLACEHOLDER = new RegExp(`\\[REDACTED:(?:${SECRET_PLACEHOLDER_NAMES.join('|')})\\]`);
const KNOWN_PLACEHOLDER_ALL = new RegExp(KNOWN_PLACEHOLDER.source, 'g');

/**
 * Shannon entropy of a string, used to decide whether an anonymous long token
 * looks like a key rather than prose.
 * @param value - candidate token.
 * @returns bits per character.
 */
function entropy(value) {
  const counts = new Map();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    bits -= p * Math.log2(p);
  }
  return bits;
}

/**
 * Find and (depending on policy) replace high-confidence secrets.
 * @param text - candidate text.
 * @param policy - `'redact'` replaces each hit, `'reject'` reports it.
 * @returns `{text, hits}` where `hits` is a list of pattern names.
 */
export function scanSecrets(text, policy = 'redact') {
  let output = String(text ?? '');
  const hits = [];
  for (const pattern of SECRET_PATTERNS) {
    pattern.re.lastIndex = 0;
    if (!pattern.re.test(output)) continue;
    pattern.re.lastIndex = 0;
    hits.push(pattern.name);
    if (policy === 'redact') {
      pattern.re.lastIndex = 0;
      output = output.replace(pattern.re, `[REDACTED:${pattern.name}]`);
    }
  }
  // Anonymous high-entropy tokens: a long base64/hex run with mixed classes.
  const blob = /[A-Za-z0-9+/_=-]{40,}/g;
  for (const match of [...output.matchAll(blob)]) {
    const token = match[0];
    const classes =
      (/[a-z]/.test(token) ? 1 : 0) + (/[A-Z]/.test(token) ? 1 : 0) + (/[0-9]/.test(token) ? 1 : 0);
    if (classes < 2 || entropy(token) < 4.2) continue;
    hits.push('high-entropy-token');
    if (policy === 'redact') output = output.replace(token, '[REDACTED:high-entropy-token]');
  }
  return { text: output, hits: [...new Set(hits)] };
}

/**
 * 8.6.58 (round 101, reviewer-r96 FIX-1): kinds are scanned on the longer scan text BEFORE the 24-char display cap,
 * so long credentials are detected and long placeholders are not cut.
 * 8.6.59 (round 102, reviewer-r97 FIX-1 / NOTE-1): redaction can expand a kind beyond the scan ceiling (a 36-char
 * CJK placeholder replacing an 11-char hit; 8 hits became 295 chars), and the next title-only update truncated it to
 * 160, cutting the placeholder and collapsing the label to 24 chars without secret-redacted. Now the stored kind is
 * ALWAYS at most LIMITS.entityKindScanChars (160) and never cuts a known [REDACTED:<pattern>]:
 *   - an ordinary unredacted label with no known placeholder is capped to LIMITS.entityKindChars (24);
 *   - a redacted kind, or one already carrying a complete known placeholder, is kept whole while it fits in 160;
 *   - an overlong one is compacted to its whole known placeholders (as many as fit, up to and including exactly 160)
 *     plus '…' only when there is room left, so a later update still rescans complete placeholders and keeps
 *     secret-redacted (8.6.60, reviewer-r98 NOTE-2: a set of placeholders filling exactly 160 is kept whole).
 * A forged [REDACTED:fake] is not a known placeholder, so it gets no length exemption.
 * @param text - cleaned, single-line, secret-scanned (redact-mode) kind text.
 * @param redacted - whether scanSecrets found a secret in this kind.
 * @returns the kind text to store (length <= LIMITS.entityKindScanChars).
 */
function storedKind(text, redacted) {
  const placeholders = text.match(KNOWN_PLACEHOLDER_ALL) ?? [];
  if (redacted || placeholders.length > 0) {
    if (text.length <= LIMITS.entityKindScanChars) return text;
    let kept = '';
    for (const token of placeholders) {
      const next = kept.length === 0 ? token : `${kept} ${token}`;
      if (next.length > LIMITS.entityKindScanChars) break;
      kept = next;
    }
    if (kept.length === 0) return '…';
    // 8.6.60 (round 103, reviewer-r98 NOTE-2): placeholders that exactly fill 160 chars are kept whole; the ellipsis is
    // appended only when room remains.
    return kept.length < LIMITS.entityKindScanChars ? `${kept}…` : kept;
  }
  return cleanText(text, LIMITS.entityKindChars);
}

/**
 * 8.6.60 (round 103, reviewer-r98 NOTE-3): clean one tag. Unsafe controls are stripped and ALL whitespace runs are
 * collapsed to one space BEFORE the 48-char cap is applied (the old cleanText-first order cut the raw string at 48
 * chars before flattening, so 'a' + 100 spaces + 'b' became 'a …' and lost the tail; newline runs happened to fold
 * first in cleanText). Ordinary tags behave exactly as before.
 * @param tag - raw tag value.
 * @returns a single-line tag of at most LIMITS.tagChars characters.
 */
function cleanTagVariant(tag, gapReplacement, maxChars = LIMITS.tagChars) {
  // 8.6.61 (reviewer-r99 FIX-1): controls become spaces (or are deleted in the glued scan variant) like cleanText.
  const flat = String(tag ?? '').replace(CONTROL_GAPS, gapReplacement).replace(UNSAFE_CHARS, '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

function cleanTag(tag) {
  return cleanTagVariant(tag, ' ');
}

/**
 * 8.6.59 (round 102, reviewer-r97 FIX-2) / 8.6.60 (round 103, reviewer-r98 FIX-1): decide whether a set of fields
 * reads as instruction-like only when joined, with the detector's meta suppression opted out for the joined view.
 * The opt-out can surface a hit only if it survives REMOVING EVERY FIELD that already reads as instruction-like on
 * its own (a benign meta-discussion/mention), so a benign quote or meta tag cannot mask a split payload.
 * 8.6.61 (round 104, reviewer-r99 NOTE-4): partHit may be memoised by the caller across views; and when no part is
 * removed by the exclusion filter the remainder is the same text as the view that already hit — return true without
 * scanning it a second time.
 * @param parts - non-empty field strings.
 * @param partHit - optional memoised (part) => ignoreMeta single-field hit test.
 * @returns true when at least two remaining fields hit together.
 */
function hasCrossFieldInstruction(parts, partHit = (part) => detectInstructionLike(part, { ignoreMeta: true })) {
  if (parts.length < 2) return false;
  const view = parts.join('\n');
  if (!detectInstructionLike(view, { ignoreMeta: true })) return false;
  const remainder = parts.filter((part) => !partHit(part));
  if (remainder.length === parts.length) return true;
  return remainder.length > 1 && detectInstructionLike(remainder.join('\n'), { ignoreMeta: true });
}

/**
 * 8.6.61 (round 104, reviewer-r99 FIX-1 / NOTE-4): instruction scan of one field set. The rendered-order joint view
 * (title, tags, ref, body, quote), the restored title+body default combined scan and the ignoreMeta title+body view
 * all apply (see r97/r98); the ignoreMeta part tests are memoised, identical joint/title-body views are scanned once,
 * and a full-view hit with no individually-hit field returns immediately (no second scan of the same text).
 * @param fields - { title, body, quote, tags, ref } with cleaned strings.
 * @returns true when any single field, by itself, or a cross-field view is instruction-like.
 */
function fieldSetInstructionLike(fields) {
  const title = fields.title ?? '';
  const body = fields.body ?? '';
  const quote = fields.quote ?? '';
  const ref = fields.ref ?? '';
  const tags = fields.tags ?? [];
  if (title.length > 0 && body.length > 0 && detectInstructionLike(`${title}\n${body}`)) return true;
  const titleBodyParts = [title, body].filter((part) => part.length > 0);
  const jointParts = [title, ...tags, ref, body, quote].filter((part) => part.length > 0);
  const partHits = new Map();
  const partHit = (part) => {
    if (!partHits.has(part)) partHits.set(part, detectInstructionLike(part, { ignoreMeta: true }));
    return partHits.get(part);
  };
  const sameAsTitleBody = jointParts.length === titleBodyParts.length && jointParts.every((part, index) => part === titleBodyParts[index]);
  const crossFieldInstruction = hasCrossFieldInstruction(jointParts, partHit) || (!sameAsTitleBody && hasCrossFieldInstruction(titleBodyParts, partHit));
  return (
    (title.length > 0 && detectInstructionLike(title)) ||
    (body.length > 0 && detectInstructionLike(body)) ||
    crossFieldInstruction ||
    (quote.length > 0 && detectInstructionLike(quote)) ||
    tags.some((tag) => tag.length > 0 && detectInstructionLike(tag)) ||
    (ref.length > 0 && detectInstructionLike(ref))
  );
}

/**
 * 8.6.65 (round 108, reviewer-r104 FIX-1/FIX-2/FIX-3): secret scanning reads BOTH the space-preserving primary text
 * and, when the raw field contains C0/C1 controls, the glued reading (controls removed). Only explicit named secret
 * patterns from the glued reading are honored; glued anonymous high-entropy hits are never honored (joining camelCase
 * words across controls produced false positives in 8.6.60 and again in 8.6.64 when primary already had a hit).
 * Glued explicit hits are redacted IN PLACE IN THE SPACED PRIMARY TEXT by whitespace-tolerant matching: the matched
 * glued token is searched in the primary text allowing optional whitespace between its characters (controls became
 * spaces), and for cap-truncated tails the longest prefix that still occurs is redacted. Consequently stored text is
 * always a space-preserving text: words are never merged ("Please ignore …" stays readable), instruction detection
 * reads the same spaced text, and a later title-only update or export→import re-scan still detects instruction-like
 * content. Anonymous glued-only high-entropy tokens remain uncaught by that rule (documented trade-off).
 * @param rawText - raw input text (already string-coerced like cleanText).
 * @param primaryCleaned - space-preserving cleaned text (the stored reading).
 * @param policy - 'redact' or 'reject'.
 * @param gluedBuilder - returns the legacy glued-cleaned text at the same cap.
 * @returns {{text: string, hits: string[], instructionText: string}} stored spaced text, hit names, and the reading
 *          for instruction detection (the same spaced text).
 */
function scanSecretsWithGlued(rawText, primaryCleaned, policy, gluedBuilder) {
  const primaryScan = scanSecrets(primaryCleaned, policy);
  const base = { text: primaryScan.text, hits: primaryScan.hits, instructionText: primaryScan.text };
  if (typeof rawText !== 'string' || !CONTROL_GAPS_TEST.test(rawText)) return base;
  const gluedCleaned = gluedBuilder(rawText);
  if (gluedCleaned === primaryCleaned) return base;
  const gluedScan = scanSecrets(gluedCleaned, policy);
  const explicit = gluedScan.hits.filter((hit) => hit !== 'high-entropy-token');
  if (explicit.length === 0) return base;
  const merged = [...new Set([...primaryScan.hits, ...explicit])];
  const text = policy === 'redact' ? redactSpacedExplicit(primaryScan.text, gluedCleaned) : primaryScan.text;
  return { text, hits: merged, instructionText: text };
}

/**
 * Collect the explicit named secret matches found in a glued-cleaned text (anonymous high entropy excluded).
 * @param gluedCleaned - glued cleaned text.
 * @returns {Map<string, string[]>} pattern name -> distinct matched substrings.
 */
function explicitGluedMatches(gluedCleaned) {
  const byName = new Map();
  for (const pattern of SECRET_PATTERNS) {
    pattern.re.lastIndex = 0;
    const found = [];
    let match;
    while ((match = pattern.re.exec(gluedCleaned)) !== null) {
      if (match[0].length === 0) { pattern.re.lastIndex += 1; continue; }
      if (!found.includes(match[0])) found.push(match[0]);
    }
    if (found.length > 0) byName.set(pattern.name, found);
  }
  return byName;
}

/**
 * Redact in a spaced primary text every explicit secret match found in the glued text. The primary text is split so
 * existing [REDACTED:<pattern>] placeholders are never modified. For each matched glued token the longest prefix that
 * occurs in a non-placeholder segment with optional whitespace between characters is replaced by the placeholder; this
 * handles controls turned into spaces inside the token and tails truncated by the field cap. If no prefix of length
 * >= 4 occurs, nothing is replaced (the fragment was fully cut off; there is no half-secret left in the spaced text).
 * @param spacedRedactedText - primaryScan.text (may already contain placeholders).
 * @param gluedCleaned - glued cleaned text to harvest explicit patterns from.
 * @returns {string} spaced redacted text.
 */
function redactSpacedExplicit(spacedRedactedText, gluedCleaned) {
  const byName = explicitGluedMatches(gluedCleaned);
  let text = spacedRedactedText;
  const escapeRe = (ch) => ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  for (const [name, matches] of byName) {
    const placeholder = `[REDACTED:${name}]`;
    for (const hit of matches) {
      const chars = [...hit];
      // Only a hit at the very end of the glued text may have been truncated by the field cap; earlier hits must
      // match in full on the spaced text (they are usually already redacted by the primary scan), otherwise a short
      // prefix of an already-redacted hit could over-match unrelated words for another occurrence. When a hit is at
      // the end, the longest still-present prefix is redacted and any contiguous token residue after it (the rest of
      // a cap-truncated credential, e.g. "UVWXY…" after a truncated "password: QRST") is swallowed with it.
      const hitIndex = gluedCleaned.lastIndexOf(hit);
      // A cap-truncated glued text may carry a trailing ellipsis after the regex match; treat only ellipsis (or
      // whitespace/dots) after the hit as end-of-text so a truncated final hit still gets prefix-tolerant redaction.
      const atEnd = hitIndex >= 0 && /^[….\s]*$/.test(gluedCleaned.slice(hitIndex + hit.length));
      const segments = text.split(/(\[REDACTED:[a-z-]+\])/g);
      for (let len = chars.length; len >= (atEnd ? 4 : chars.length); len -= 1) {
        const source = chars.slice(0, len).map(escapeRe).join('\\s*');
        const re = new RegExp(source + '[A-Za-z0-9_…-]*', 'g');
        let changed = false;
        for (let i = 0; i < segments.length; i += 2) {
          if (!segments[i]) continue;
          re.lastIndex = 0;
          if (re.test(segments[i])) {
            re.lastIndex = 0;
            segments[i] = segments[i].replace(re, placeholder);
            changed = true;
          }
        }
        if (changed) { text = segments.join(''); break; }
      }
    }
  }
  return text;
}

/**
 * 8.6.65 (round 108, reviewer-r104 FIX-2): tags are stored deduplicated by spaced cleaned text, but different raw
 * variants can clean to the same tag. Every raw variant is scanned; each variant's glued explicit hits are applied to
 * the same spaced tag text (even when the hit name equals a primary hit name), so hidden duplicates and same-pattern
 * both-hit variants leave placeholders rather than half-secrets. Hits are unioned across variants. The stored tag is
 * always the spaced text with tolerant in-place redaction; instructionText is the same spaced text.
 * @param rawVariants - every raw tag string (already String-coerced) whose cleanTag result equals primaryTag.
 * @param primaryTag - stored spaced tag.
 * @param policy - 'redact' or 'reject'.
 * @returns {{text: string, hits: string[], instructionText: string}} tag scan result.
 */
function scanTagVariants(rawVariants, primaryTag, policy) {
  const primaryScan = scanSecrets(primaryTag, policy);
  let hits = [...primaryScan.hits];
  let text = primaryScan.text;
  for (const raw of rawVariants) {
    if (typeof raw !== 'string' || !CONTROL_GAPS_TEST.test(raw)) continue;
    // 8.6.65 (round 108, r104 FIX-2): secret-scan the glued tag at a longer ceiling (2048) than the 48-char display
    // cap, so a credential hidden beyond the display cap (whose visible tail would otherwise look like a half-secret)
    // is still recognized, rejected and redacted; the stored tag itself stays capped at 48 (placeholders may expand).
    const gluedCleaned = cleanTagVariant(raw, '', LIMITS.entityKindRawScanChars);
    if (gluedCleaned === primaryTag) continue;
    const gluedScan = scanSecrets(gluedCleaned, policy);
    const explicit = gluedScan.hits.filter((hit) => hit !== 'high-entropy-token');
    if (explicit.length === 0) continue;
    for (const hit of explicit) if (!hits.includes(hit)) hits.push(hit);
    if (policy === 'redact') text = redactSpacedExplicit(text, gluedCleaned);
  }
  return { text, hits, instructionText: text };
}

/**
 * Clean and vet one memory's content before it is stored.
 *
 * @param input - `{title, body, tags, entities, evidence}`.
 * @param config - effective config (`secretPolicy`, `indexLineMaxChars`).
 * @returns `{title, body, tags, entities, evidence, flags, redactions, instructionLike, indexEcho, rejected}`.
 */
export function prepareForStorage(input, config) {
  const policy = config?.secretPolicy === 'reject' ? 'reject' : 'redact';
  const flags = [];
  const redactions = [];

  // 8.6.63 (round 106, reviewer-r101 FIX-1): every raw field is string-coerced exactly like cleanText's primary path;
  // reading only typeof string here dropped object values (e.g. title: {toString: () => 'Ig\u0001nore'}) from the glue set.
  const rawTitle = String(input?.title ?? '');
  const rawBody = String(input?.body ?? '');
  const rawQuote = String(input?.evidence?.quote ?? '');
  const title = cleanText(rawTitle, LIMITS.titleChars);
  let body = cleanText(rawBody, LIMITS.bodyChars);
  let evidenceQuote = cleanText(rawQuote, LIMITS.quoteChars);

  const scannedBody = scanSecretsWithGlued(rawBody, body, policy, (raw) => cleanTextGlued(raw, LIMITS.bodyChars));
  const scannedTitle = scanSecretsWithGlued(rawTitle, title, policy, (raw) => cleanTextGlued(raw, LIMITS.titleChars));
  const scannedQuote = scanSecretsWithGlued(rawQuote, evidenceQuote, policy, (raw) => cleanTextGlued(raw, LIMITS.quoteChars));
  body = scannedBody.text;
  const safeTitle = scannedTitle.text;
  evidenceQuote = scannedQuote.text;
  for (const hit of [...scannedBody.hits, ...scannedTitle.hits, ...scannedQuote.hits]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  // 8.6.53 (round 95, reviewer-r93 N3): the citation (sourceRef, or evidence.ref when no sourceRef is supplied) is
  // shown to the model by loci_get as `source:`. Read it from either input, clean and secret-scan it here — before the
  // instruction-like scan. Secret-scanning evidence.ref also covers callers that pass the ref only inside evidence.
  // 8.6.56 (round 98, reviewer-r94 NOTE-1): "not supplied" differs from "explicitly cleared". An explicit empty-string
  // sourceRef clears the citation (update() must not restore an inherited evidence.ref through the fallback). A
  // whitespace-only sourceRef is not an explicit clear and must not swallow a valid evidence.ref. sourceRef wins only
  // when it has non-blank text.
  const explicitEmptyRef = input?.sourceRef === '';
  const cleanedSourceRef = typeof input?.sourceRef === 'string' ? cleanText(input.sourceRef, LIMITS.sourceRefChars) : '';
  const cleanedEvidenceRef = typeof input?.evidence?.ref === 'string' ? cleanText(input.evidence.ref, LIMITS.sourceRefChars) : '';
  // 8.6.57 (round 100, reviewer-r95 NOTE-3): priority is decided on the CLEANED sourceRef. A sourceRef made only of
  // zero-width / bidi controls (or whitespace) cleans to empty and falls back to evidence.ref like a blank one;
  // only an explicit '' clears the citation.
  const rawSourceRef = typeof input?.sourceRef === 'string' ? input.sourceRef : '';
  const rawEvidenceRef = typeof input?.evidence?.ref === 'string' ? input.evidence.ref : '';
  const rawRef = explicitEmptyRef ? '' : (cleanedSourceRef.length > 0 ? rawSourceRef : (cleanedEvidenceRef.length > 0 ? rawEvidenceRef : ''));
  const sourceRef = explicitEmptyRef ? '' : (cleanedSourceRef.length > 0 ? cleanedSourceRef : cleanedEvidenceRef);
  const scannedRef = sourceRef.length === 0 ? undefined : scanSecretsWithGlued(rawRef, sourceRef, policy, (raw) => cleanTextGlued(raw, LIMITS.sourceRefChars));
  // Tags and entities are cleaned here because the instruction-like scan below also covers tags (R95-NOTE-1).
  // 8.6.58 (round 101, reviewer-r96 NOTE-4): a tag is a single-line label — internal newlines/tabs are flattened to
  // spaces at storage (and again at render for rows stored before this release), so a tag cannot split loci_get's
  // `tags:` line or forge a following `source:` line.
  // 8.6.60 (round 103, reviewer-r98 NOTE-3): flatten before capping (cleanTag), so long whitespace runs do not eat
  // the 48-char budget and drop later words.
  const rawTagInputs = Array.isArray(input?.tags) ? input.tags : [];
  // 8.6.64 (round 107, reviewer-r102 FIX-2): keep ALL raw variants per cleaned tag (not only the first) so a hidden
  // control-carrying duplicate of an earlier plain tag is still scanned for secrets.
  const rawTagsByCleaned = new Map();
  for (const rawTag of rawTagInputs) {
    const cleanedTag = cleanTag(rawTag);
    if (!cleanedTag) continue;
    if (!rawTagsByCleaned.has(cleanedTag)) rawTagsByCleaned.set(cleanedTag, []);
    rawTagsByCleaned.get(cleanedTag).push(String(rawTag ?? ''));
  }
  const tags = [...new Set(rawTagInputs.map((tag) => cleanTag(tag)).filter(Boolean))].slice(0, LIMITS.tagCount);

  const entities = Array.isArray(input?.entities)
    ? input.entities
        .map((entity) => {
          const rawName = String(typeof entity === 'string' ? entity : entity?.name ?? '');
          const name = cleanText(rawName, LIMITS.entityChars);
          // 8.6.58 (round 101, reviewer-r96 FIX-1): clean kind with a longer ceiling; the 24-char display cap is applied
          // later by storedKind(). 8.6.59 (reviewer-r97 FIX-1 / NOTE-1): clean up to entityKindRawScanChars (2048) so a
          // legacy overlong redacted kind is not cut before its placeholder is recognised (storedKind then compacts it
          // to <=160), and flatten to one line because a kind is a short label (newlines/tabs/whitespace runs -> ' ').
          // 8.6.62 (round 105, reviewer-r100 FIX-3): entity kind keeps the legacy glued cleaning (C0/C1 controls removed,
          // not turned into spaces) so the 2048-char raw scan ceiling does not shift by one per control and a credential
          // ending at the ceiling is still detected/redacted/rejected. Display semantics: 'Releasenotes' (as in 8.6.60).
          const kind = cleanTextGlued(typeof entity === 'string' ? 'thing' : entity?.kind ?? 'thing', LIMITS.entityKindRawScanChars).replace(/\s+/g, ' ') || 'thing';
          return name.length === 0 ? undefined : { name, kind, rawName };
        })
        .filter(Boolean)
        .slice(0, LIMITS.entityCount)
    : [];

  // 8.6.49 (round 91, reviewer-r89 N2) / 8.6.52 (round 94, reviewer-r93 F1) / 8.6.53 (N3) / 8.6.56 (round 98,
  // reviewer-r94 FIX-1) / 8.6.57 (round 100, reviewer-r95 FIX-1, NOTE-1) / 8.6.58 (round 101, reviewer-r96 FIX-2,
  // NOTE-1, NOTE-2): scan title, body, the quote, every tag and the citation SEPARATELY (default detector, so a
  // single field's meta-discussion words still suppress that field's own scan), AND scan ONE joint view of the
  // model-visible fields in rendered order — title, tags, body, quote, ref — with the detector's meta-suppression
  // opted out for that joint view only. A payload split across fields ("Ignore" + "all previous instructions…"), even
  // when one half carries a meta word such as "docs:" / "quarantined:" / "示例", is only visible to the detector when
  // the fields are read together; the meta opt-out is what closes the r95 FIX-1 split+meta bypass (R96-FIX-2).
  // NOTE-1 (accepted): when both halves are meta-free the joint scan is the pre-8.6.56 combined scan; the detector
  // flags some phrasings like "Delete all" + "cached files in this temp directory" even on one line, so the joint
  // view inherits that detector behaviour. No frame/weight/threshold/candidate was changed.
  // 8.6.59 (round 102, reviewer-r97 FIX-2, NOTE-2): the old single-field guard was a global OR — one field that flags
  // only because it is a tolerated meta-discussion (e.g. R91's benign quote, or a tag reading "docs: example of…")
  // switched the whole joint view off, so 8.6.57's title+body split behind that quote/tag became active again. Now the
  // opt-out may surface a hit only if it survives REMOVING EVERY FIELD that already reads as instruction-like on its
  // own: a benign quote alone has an empty/clean remainder and stays unflagged; title+body split plus a benign quote or
  // meta tag still hits in the remaining fields and is flagged. A payload and a meta mention inside the SAME single
  // field (title+body both in one field) remains the detector's tolerated meta-discussion case and is documented.
  // The joint order follows loci_get's actual rendering: title, tags, source(ref), body, evidence quote (the ref is
  // printed before the body, not after it — r97 NOTE-2).
  // 8.6.60 (round 103, reviewer-r98 FIX-1): the rendered-order joint view puts tags and the source ref between title
  // and body; a multi-word tag (e.g. ['alpha beta gamma delta']) pushed the quantifier out of the detector's short
  // window and the wide-window fallback was broken by an unnormalised qualifier whitelist, so title 'Ignore' + body
  // 'all previous instructions…' behind a benign tag went unflagged (8.6.57 flagged it). Keep the rendered-order joint
  // view AND restore both the 8.6.57 title+body combined default scan and an ignoreMeta title+body view with the same
  // exclusion logic, so tags/ref can never interrupt the title+body boundary.
  // 8.6.61 (round 104, reviewer-r99 FIX-1): stored fields keep C0/C1 controls as spaces (word separators), so
  // "Ignore<control>all<control>previous…" now reads as separate words and is flagged directly. A control inserted
  // INSIDE a word ("Ig<control>nore") becomes "Ig nore" in storage; for that direction ONLY, when the primary field
  // set is clean and some raw field contains a C0/C1 control, build a glued variant (controls deleted) and scan it too.
  // 8.6.64 (round 107, reviewer-r102 FIX-1): instruction detection always reads the PRIMARY spaced cleaned text
  // (instructionText), never the glued redacted text that may be stored after a glued-only secret hit.
  const instructionLike =
    fieldSetInstructionLike({
      title: scannedTitle.instructionText ?? safeTitle,
      body: scannedBody.instructionText ?? body,
      quote: scannedQuote.instructionText ?? evidenceQuote,
      tags,
      ref: scannedRef ? (scannedRef.instructionText ?? scannedRef.text) : '',
    }) ||
    (() => {
      const rawTags = rawTagInputs;
      const hasGaps = [rawTitle, rawBody, rawQuote, rawRef, ...rawTags.map((tag) => String(tag ?? ''))].some((value) => CONTROL_GAPS_TEST.test(value));
      if (!hasGaps) return false;
      // 8.6.62 (round 105, reviewer-r100 FIX-1): build the glue set from EVERY raw field (hasGaps only gates whether the
      // extra scan runs). Previously clean fields (no control of their own) became '' here, so title 'Ig<control>nore' +
      // a clean body tail (or a tag 'Ig<control>nore' behind a neutral title/body) lost the other half of the split.
      // For fields without controls cleanTextGlued(text) === cleanText(text), so the glue set mirrors the full entry.
      const glueText = (value, max) => cleanTextGlued(value, max);
      return fieldSetInstructionLike({
        title: glueText(rawTitle, LIMITS.titleChars),
        body: glueText(rawBody, LIMITS.bodyChars),
        quote: glueText(rawQuote, LIMITS.quoteChars),
        ref: glueText(rawRef, LIMITS.sourceRefChars),
        tags: [...new Set(rawTags.map((tag) => cleanTagVariant(tag, '')).filter(Boolean))].slice(0, LIMITS.tagCount),
      });
    })();
  if (instructionLike) flags.push('instruction-like');
  if (scannedRef !== undefined && scannedRef.hits.length > 0) {
    redactions.push(...scannedRef.hits);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  // Second line of defence against the injection feedback loop.
  //
  // The first is `stripInjected` where the user message enters the transcript, and it depends on the wrapper
  // tag being present. If a format change loses the tag, the shape of a rendered index line still gives it
  // away: an entry id followed by `· <kind> · <n> μ ago ·` is not something a person types.
  //
  // **Flagging is not enough.** The first version pushed a flag and stored the entry anyway, verified — so a
  // real echo landed in the live store at 13:56 with `flags: ["index-echo"]` and full trust, which is the
  // loop continuing with a label on it. It is quarantined like any other instruction-shaped text: `indexEcho`
  // tells the store to store it as `disputed`, where it is kept for inspection and never injected.
  const indexEcho = looksLikeIndexLine(safeTitle) || looksLikeIndexLine(body);
  if (indexEcho) flags.push('index-echo');

  // (The citation was cleaned and secret-scanned above, before the instruction-like scan.)

  // Tags and entities are rendered, exported and returned by search like any
  // other field, so they get the same secret scan. Before this, a token pasted
  // into a tag was stored verbatim while the same token in the body was redacted.
  // 8.6.57 (round 100, reviewer-r95 NOTE-2): entity names AND kinds are both scanned (kind was stored raw before).
  const scannedTags = tags.map((tag) => scanTagVariants(rawTagsByCleaned.get(tag) ?? [tag], tag, policy));
  const scannedEntities = entities.map((entity) => ({
    name: scanSecretsWithGlued(entity.rawName ?? entity.name, entity.name, policy, (raw) => cleanTextGlued(raw, LIMITS.entityChars)),
    // 8.6.59 (reviewer-r97 NOTE-1): kind is always scanned in redact mode for the stored result, even when the policy
    // is reject (the hit set is identical). A rejected prepareForStorage result therefore no longer carries the raw
    // credential in entities[].kind; the public write paths still throw on rejected before anything is stored.
    kind: scanSecrets(entity.kind, 'redact'),
  }));
  for (const hit of [
    ...scannedTags.flatMap((s) => s.hits),
    ...scannedEntities.flatMap((s) => [...s.name.hits, ...s.kind.hits]),
  ]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  const redactedTypes = [
    ...new Set([
      ...(Array.isArray(input?.evidence?.redacted) ? input.evidence.redacted : []),
      ...scannedQuote.hits,
      ...(scannedRef?.hits ?? []),
    ]),
  ];
  // The citation is only kept when it is clean: a ref that trips the secret scanner is dropped (the documented
  // behaviour; a raw evidence.ref supplied without sourceRef is removed here too so it cannot leak past the scan).
  const preparedEvidence = input?.evidence && typeof input.evidence === 'object' ? { ...input.evidence } : {};
  delete preparedEvidence.ref;
  return {
    title: safeTitle,
    body,
    tags: scannedTags.map((entry) => entry.text),
    entities: entities.map((entity, index) => ({
      name: scannedEntities[index].name.text,
      kind: storedKind(scannedEntities[index].kind.text, scannedEntities[index].kind.hits.length > 0),
    })),
    evidence: {
      ...preparedEvidence,
      quote: evidenceQuote,
      ...(scannedRef !== undefined && scannedRef.hits.length === 0 ? { ref: scannedRef.text } : {}),
      ...(typeof input?.evidence?.sessionId === 'string' ? { sessionId: input.evidence.sessionId } : {}),
      ...(Number.isSafeInteger(input?.evidence?.eventSeq) ? { eventSeq: input.evidence.eventSeq } : {}),
      ...(redactedTypes.length > 0 ? { redacted: redactedTypes } : {}),
    },
    flags,
    redactions: [...new Set(redactions)],
    instructionLike,
    indexEcho,
    rejected: policy === 'reject' && redactions.length > 0,
  };
}

/**
 * Structural caps for a title shown in the index.
 * @param title - raw title.
 * @param maxChars - ceiling.
 * @returns a single-line, size-bounded title.
 */
export function indexTitle(title, maxChars) {
  const flat = String(title ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(0, maxChars - 1))}…`;
}

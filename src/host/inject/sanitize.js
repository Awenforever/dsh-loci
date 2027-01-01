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
  /** 8.6.219 (round 272): aliases are labels like tags; caps match mergeAliases (32) and the host tool (120 chars). */
  aliasCount: 32,
  aliasChars: 120,
  /** 8.6.221 (round 274): class-specific lesson fields keep the store's existing #lessonFields ceilings. */
  whenConditionChars: 300,
  attemptChars: 400,
  outcomeChars: 1000,
  nextChars: 800,
  /** Procedure / boundary texts: generous direct-Store ceilings (the host tools enforce tighter limits on callers). */
  goalChars: 1000,
  outcomeKeyChars: 1000,
  verifyCmdChars: 2000,
  stepCount: 64,
  stepChars: 2000,
  exceptionCount: 64,
  exceptionChars: 2000,
  /** 8.6.222 (round 275): metadata rendered beside the body — labels and lineage string values. */
  scopeLabelChars: 300,
  sourceSessionChars: 300,
  sourceSessionTitleChars: 300,
  lineageValueChars: 2000,
  /** 8.6.223 (round 276): structured metadata — evidence extras, hit sets and provenance labels. */
  evidenceValueChars: 2000,
  hitSessionCount: 128,
  hitSessionValueChars: 300,
  provenanceNodeCount: 64,
  provenanceValueChars: 2000,
  /** 8.6.226 (round 279): identity metadata — trusted source, verifier label and the scope key. */
  trustSourceChars: 300,
  verifiedByChars: 300,
  scopeKeyChars: 300,
  /** 8.6.227 (round 280): caller-supplied memory id — a printed identifier and primary key. */
  memoryIdChars: 128,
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
const UNSAFE_TEST = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u00ad\u180e\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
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
    // 8.6.70 (round 112, reviewer-r108 NOTE-2): optional closing quote after the keyword so JSON/JSON5 keys such as
    // "password":"…" or 'api_key': '…' are matched; values keep the same length/shape rules and optional quotes.
    // 8.6.73 (round 115, reviewer-r109 NOTE-1/NOTE-2): a quoted value that starts with >=16 token-class characters may
    // continue with ANY characters up to and including its closing quote (punctuation, spaces, escapes, e.g.
    // "ABCDEFGHIJKLMNOP!@#QRSTUVWXYZ012345"), so the whole quoted value is replaced and no suffix stays in plaintext.
    // Quoted values that do not start with that 16-char token-class prefix are left alone (avoids flagging prose like
    // "password": "must be at least 16 characters"). Unquoted assignments keep the previous value rule. The output is
    // still a text-level placeholder for key+value ({"password":"…"} -> {"[REDACTED:credential-assignment]}), so the
    // known NOTE-2 residual that a redacted JSON/JSON5 object is no longer structurally valid is unchanged.
    // 8.6.74 (round 116): the fallback branch also allows an opening quote, so an UNCLOSED quoted value (or a quoted
    // value whose closing quote lies beyond the scan cap) still matches its token-class prefix — 8.6.73 regressed here.
    // 8.6.75 (round 117, reviewer-r111 FIX-3/FIX-4): the closed-quote branches use a token-prefix lookahead plus a
    // disjoint escape-aware body (?:\\.|[^"\\\r\n])*" so (a) JSON/JSON5 escaped closing quotes (\" / \') do not
    // truncate the value, and (b) an unclosed long token run no longer backtracks over overlapping {16,}/[^"]* runs
    // (the lookahead checks the prefix once; the body consumes deterministically).
    // 8.6.76 (round 118, reviewer-r112 FIX-1): an UNCLOSED quoted value (no real closing quote, possibly with literal
    // backslash escapes such as \t or \" at the end) now has its own escape-aware branch: opening quote + >=16
    // token-class prefix (lookahead) + escape-aware non-space run (\\[^\s] or [^\s"'\\]), so escaped suffixes are
    // consumed whole again like 8.6.72/8.6.74 did (which treated the escaped quote as a closing quote). The final
    // optional-quote token fallback remains for inputs whose body cannot start the escape-aware run.
    // 8.6.77 (round 119, reviewer-r113 FIX-1): the closed-quote bodies refuse to consume a new credential-key assignment
    // introducer (English or CJK keyword + optional quote + :=) at any position, so an opening quote of a LATER assignment
    // can never be mistaken for the closing quote of an earlier UNCLOSED value (multiple-assignment leak). The unclosed
    // branches are split per opening quote so the other quote type is ordinary text, and a lone trailing backslash at EOF
    // is consumed (\\$); a backslash+space still stops before the backslash (reviewer-r113 NOTE-2).
    // 8.6.79 (round 121, reviewer-r115 FIX-1): the lookbehind (?<![A-Za-z0-9_]) applies ONLY to the English keyword
    // alternatives; CJK alternatives carry no lookbehind, so a CJK keyword directly after ASCII letters/digits/_ or an
    // escape (wifi密码：, x密码：, 1密码：, _密码：, \x密码：) still triggers the guard. The lookbehind is ONE character:
    // English keywords preceded by a letter/digit/_ (mypassword:, xpassword:, _password:, \apassword:, \xpassword:)
    // are not matched by the primary pattern and never trigger the guard — that remains a documented boundary, not a
    // fix. Escape atoms in closed AND unclosed bodies check the guard AFTER the backslash (\\(?!BODY).) so
    // \password:/\api_key:/\密码: cannot smuggle a later assignment past the boundary; unclosed bodies check the guard
    // at every position so an assignment directly abutting punctuation (password: "TOKEN'password: "SECRET") stops the
    // run and the later key is matched and redacted by the global scan.
    // 8.6.80 (round 122, reviewer-r116 FIX-1): an assignment introducer only stops a quoted body when it is followed
    // by a value the scanner would actually accept for that keyword family: English needs an optional quote plus 16
    // token-class chars (or 16 unquoted token-class chars), CJK needs a quote plus 5 token-class chars or a non-quoted
    // run of 6 non-space chars. Before this, a plain "wifi密码： note …" inside a closed credential value aborted the
    // closed match, fell back to the unclosed branch and left the tail (including a real-looking token) in plaintext
    // while still reporting only secret-redacted.
    re: /\b(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:=]\s*(?:"(?=[A-Za-z0-9_./+-]{16,})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6}))).|[^"\\\r\n]))*"|'(?=[A-Za-z0-9_./+-]{16,})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6}))).|[^'\\\r\n]))*'|"(?=[A-Za-z0-9_./+-]{16})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\$|\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))[^\s]|[^\s"\\]))*|'(?=[A-Za-z0-9_./+-]{16})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\$|\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))[^\s]|[^\s'\\]))*|["']?[A-Za-z0-9_./+-]{16,}["']?)/gi,
  },
  // The product is Chinese-first; a scanner that only knows English words misses
  // the most likely way a Chinese-speaking user leaks a credential.
  {
    name: 'credential-assignment-cjk',
    // 8.6.73: optional closing quote after the keyword and quoted values in JSON/JSON5 (e.g. {"密码":"abcdefghijklmn"})
    // are matched including their closing quote; a quoted value must START with >=6 token-class (ASCII
    // alphanumeric/._+-) characters and may then continue to its closing quote, so Chinese prose values such as
    // {"密码":"请输入至少六位字符"} are not flagged. Unquoted values keep the previous \S{6,} rule. Text-level
    // placeholder output shape is unchanged (NOTE-2 structure residual remains).
    // 8.6.74 (round 116): an unclosed quoted value starting with >=6 ASCII token-class characters is matched too
    // (opening quote + token prefix + rest of the non-space, non-quote run), fixing the 8.6.73 regression where
    // 密码: "abcdefghijklmn (no closing quote) was stored verbatim. Chinese prose after a quote still does not match.
    // 8.6.75 (round 117, reviewer-r111 FIX-2/FIX-3/FIX-4): closed-quote branches are escape-aware and lookahead-based
    // like credential-assignment; the unquoted branch is (?!["'])\S{6,} so an unquoted CJK value containing an embedded
    // quote/apostrophe (密码：abcdef"ghijkl) is consumed whole again (8.6.73/8.6.74 truncated it at the quote) while a
    // value that STARTS with a quote still has to pass the quoted branches (Chinese prose after a quote is not
    // flagged). 8.6.76 (round 118): quoted CJK lookaheads use >=5 ASCII token-class chars (old \S{6,} counted the
    // opening quote, so 密码:"Basic …"/"short" were matched before 8.6.75, regressed in 8.6.75's {6,} threshold, and work
    // again here; quoted Chinese prose has no ASCII start and stays unflagged). The unclosed-quote branch body is now
    // strictly disjoint (\\[^\s] or [^\s"'\\]) so it no longer treats a backslash+space as an escape (reviewer-r112 NOTE-2).
    re: /(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:"(?=[A-Za-z0-9_./+-]{5,})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6}))).|[^"\\\r\n]))*"|'(?=[A-Za-z0-9_./+-]{5,})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6}))).|[^'\\\r\n]))*'|"(?=[A-Za-z0-9_./+-]{5})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\$|\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))[^\s]|[^\s"\\]))*|'(?=[A-Za-z0-9_./+-]{5})(?:(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))(?:\\$|\\(?!(?:(?<![A-Za-z0-9_])(?:api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{16})|[A-Za-z0-9_./+-]{16})|(?:密码|口令|密钥|秘钥|令牌|私钥|访问令牌)["']?\s*[:：=]\s*(?:["'](?=[A-Za-z0-9_./+-]{5})|(?!["'])\S{6})))[^\s]|[^\s'\\]))*|(?!["'])\S{6,})/g,
  },
  { name: 'google-api-key', re: /\bAIza[0-9A-Za-z_-]{30,}\b/g },
  { name: 'slack-token', re: /\bxox[abprs]-[0-9A-Za-z-]{10,}\b/g },
  { name: 'stripe-key', re: /\b(?:sk|rk)_(?:live|test)_[0-9A-Za-z]{16,}\b/g },
  { name: 'gitlab-token', re: /\bglpat-[0-9A-Za-z_-]{16,}\b/g },
  { name: 'npm-token', re: /\bnpm_[0-9A-Za-z]{30,}\b/g },
  // A presigned URL grants access without any header, so the signature segment is
  // the credential even though it looks like a hex blob.
  { name: 'presigned-url', re: /[?&](?:X-Amz-Signature|X-Amz-Credential|Signature|sig|token)=[0-9A-Za-z%._~-]{16,}/gi },
  // 8.6.73: JSON/JSON5 quoted keys and quoted scheme values, e.g. {"Authorization":"Basic dXNlcjpwYXNzd29yZA=="};
  // an optional closing quote after the token is consumed so no stray quote remains (text-level output shape
  // {"[REDACTED:basic-auth-header]} keeps the known NOTE-2 JSON-structure residual).
  { name: 'basic-auth-header', re: /\bAuthorization["']?\s*:\s*["']?(?:Basic|Token)\s+[A-Za-z0-9+/=._-]{16,}["']?/gi },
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
 * @param fields - { title, body, quote, tags, aliases, ref, extras } with cleaned strings.
 * @returns true when any single field, by itself, or a cross-field view is instruction-like.
 */
function fieldSetInstructionLike(fields) {
  const title = fields.title ?? '';
  const body = fields.body ?? '';
  const quote = fields.quote ?? '';
  const ref = fields.ref ?? '';
  const tags = fields.tags ?? [];
  // 8.6.219 (round 272): aliases are model-visible labels too — old wording kept searchable and echoed back in the
  // revise reply. They join the joint view beside tags and get their own single-field scan, so an instruction-shaped
  // alias withholds the entry and a payload split between an alias and another field is caught like a tag split.
  const aliases = fields.aliases ?? [];
  // 8.6.221 (round 274): the class-specific texts (when / attempt / outcome / next / goal / outcomeKey / verifyCmd /
  // each step / each exception) are model-visible too. They join the joint view after the quote and get their own
  // single-field scan, so an instruction-shaped step or a payload split between body and goal is caught like any
  // other rendered field.
  const extras = fields.extras ?? [];
  if (title.length > 0 && body.length > 0 && detectInstructionLike(`${title}\n${body}`)) return true;
  const titleBodyParts = [title, body].filter((part) => part.length > 0);
  const jointParts = [title, ...tags, ...aliases, ref, body, quote, ...extras].filter((part) => part.length > 0);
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
    aliases.some((alias) => alias.length > 0 && detectInstructionLike(alias)) ||
    extras.some((part) => part.length > 0 && detectInstructionLike(part)) ||
    (ref.length > 0 && detectInstructionLike(ref))
  );
}

/**
 * 8.6.67 (round 109, reviewer-r105 FIX-1/FIX-2/FIX-3/FIX-4/FIX-5): every cleaned character remembers the raw index it
 * came from. This mirrors cleanTextVariant (line endings, C0/C1 controls -> gapReplacement, UNSAFE removal, newline
 * run collapse, trim, cap with ellipsis). Stored text is the spaced variant; the glued variant (gapReplacement '')
 * is only a scanning aid. Span redaction (below) maps glued hits back through raw indices, so no prefix regex is
 * ever run over already-redacted text.
 * @param text - raw field text.
 * @param maxChars - field cap.
 * @param gapReplacement - ' ' for the stored reading, '' for the glued scan reading.
 * @returns {{text: string, map: number[]}} cleaned text and parallel raw index (-1 for the synthesized ellipsis).
 */
function cleanTextMapped(text, maxChars, gapReplacement) {
  const raw = String(text ?? '');
  const chars = [];
  const map = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === '\r') {
      chars.push('\n'); map.push(i);
      if (raw[i + 1] === '\n') i += 1;
      continue;
    }
    if (CONTROL_GAPS_TEST.test(ch)) {
      if (gapReplacement) for (const g of gapReplacement) { chars.push(g); map.push(i); }
      continue;
    }
    if (UNSAFE_TEST.test(ch)) continue;
    chars.push(ch); map.push(i);
  }
  const collapsedChars = [];
  const collapsedMap = [];
  for (let j = 0; j < chars.length;) {
    if (chars[j] === '\n') {
      let k = j; while (k < chars.length && chars[k] === '\n') k += 1;
      const keep = k - j >= 4 ? 3 : k - j;
      for (let t = 0; t < keep; t += 1) { collapsedChars.push(chars[j + t]); collapsedMap.push(map[j + t]); }
      j = k;
    } else { collapsedChars.push(chars[j]); collapsedMap.push(map[j]); j += 1; }
  }
  const joined = collapsedChars.join('');
  const start = joined.length - joined.trimStart().length;
  let end = joined.length - (joined.length - joined.trimEnd().length);
  if (end < start) end = start;
  let rChars = collapsedChars.slice(start, end);
  let rMap = collapsedMap.slice(start, end);
  if (rChars.length > maxChars) {
    const keep = Math.max(0, maxChars - 1);
    rChars = rChars.slice(0, keep); rMap = rMap.slice(0, keep);
    rChars.push('…'); rMap.push(-1);
  }
  return { text: rChars.join(''), map: rMap };
}

/**
 * Tag cleaning with raw-index map (mirrors cleanTagVariant: controls -> gapReplacement, UNSAFE removal, whitespace
 * runs -> one space, trim, cap with ellipsis).
 * @param text - raw tag.
 * @param maxChars - cap.
 * @param gapReplacement - ' ' for stored tags, '' for glued scanning.
 * @returns {{text: string, map: number[]}} cleaned tag and raw index map.
 */
function cleanTagMapped(text, maxChars, gapReplacement) {
  const raw = String(text ?? '');
  const chars = [];
  const map = [];
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (CONTROL_GAPS_TEST.test(ch)) {
      if (gapReplacement) for (const g of gapReplacement) { chars.push(g); map.push(i); }
      continue;
    }
    if (UNSAFE_TEST.test(ch)) continue;
    chars.push(ch); map.push(i);
  }
  const colChars = [];
  const colMap = [];
  for (let i = 0; i < chars.length;) {
    if (/\s/.test(chars[i])) {
      let k = i; while (k < chars.length && /\s/.test(chars[k])) k += 1;
      colChars.push(' '); colMap.push(map[i]); i = k;
    } else { colChars.push(chars[i]); colMap.push(map[i]); i += 1; }
  }
  const joined = colChars.join('');
  const start = joined.length - joined.trimStart().length;
  let end = joined.length - (joined.length - joined.trimEnd().length);
  if (end < start) end = start;
  let rChars = colChars.slice(start, end);
  let rMap = colMap.slice(start, end);
  if (rChars.length > maxChars) {
    const keep = Math.max(0, maxChars - 1);
    rChars = rChars.slice(0, keep); rMap = rMap.slice(0, keep);
    rChars.push('…'); rMap.push(-1);
  }
  return { text: rChars.join(''), map: rMap };
}

/**
 * Scan a cleaned text exactly like scanSecrets (patterns in order on the progressively redacted text, then optional
 * anonymous high-entropy) but keep per-character atoms: each atom remembers the original text range it came from.
 * policy 'reject' reports hits without replacing characters (same unredacted text as scanSecrets(..., 'reject')).
 * @param text - cleaned text.
 * @param policy - 'redact' or 'reject'.
 * @param includeHighEntropy - whether the anonymous high-entropy rule runs on this reading.
 * @returns {{text: string, hits: string[], atoms: object[]}} redacted text, hit names, character atoms.
 */
// 8.6.71 (reviewer-r109 FIX-2): cheap prefilter for the explicit named patterns. Every SECRET_PATTERNS entry has a
// mandatory literal or keyword listed here (case-insensitive superset); if none is present no explicit pattern can
// match the text, so the 17 regex scans are skipped (the anonymous high-entropy rule still runs when requested).
// Placeholder text produced by earlier matches cannot introduce a new explicit anchor (placeholders are
// [REDACTED:<pattern-name>] and none of the retained names contains an anchor literal followed by : / = value form).
const EXPLICIT_SECRET_ANCHOR = /(?:sk-|akia|asia|gh[pousr]_|github_pat_|eyj|bearer|postgres|mysql|mongodb|redis|amqp|api[_-]?key|apikey|access[_-]?token|auth[_-]?token|client[_-]?secret|password|passwd|pwd|密码|口令|密钥|秘钥|令牌|私钥|访问令牌|aiza|xox[abprs]-|sk_(?:live|test)_|rk_(?:live|test)_|glpat-|npm_|[?&](?:x-amz-signature|x-amz-credential|signature|sig|token)=|authorization|private key)/i;

function scanSecretsWithAtoms(text, policy, includeHighEntropy = true) {
  let atoms = [];
  for (let i = 0; i < text.length; i += 1) atoms.push({ ch: text[i], start: i, end: i + 1, placeholder: null });
  const hits = [];
  const join = () => atoms.map((atom) => atom.ch).join('');
  const applyMatches = (matches, name) => {
    const placeholder = `[REDACTED:${name}]`;
    const nextAtoms = [];
    let mIdx = 0;
    let i = 0;
    while (i < atoms.length) {
      const m = mIdx < matches.length ? matches[mIdx] : null;
      if (m && i === m[0]) {
        const start = atoms[m[0]].start;
        const end = atoms[m[1] - 1].end;
        for (const ch of placeholder) nextAtoms.push({ ch, start, end, placeholder: name });
        i = m[1];
        mIdx += 1;
      } else { nextAtoms.push(atoms[i]); i += 1; }
    }
    atoms = nextAtoms;
  };
  if (EXPLICIT_SECRET_ANCHOR.test(text)) {
    for (const pattern of SECRET_PATTERNS) {
      pattern.re.lastIndex = 0;
      const current = join();
      const matches = [];
      let m;
      while ((m = pattern.re.exec(current)) !== null) {
        if (m[0].length === 0) { pattern.re.lastIndex += 1; continue; }
        matches.push([m.index, m.index + m[0].length]);
      }
      if (matches.length === 0) continue;
      hits.push(pattern.name);
      if (policy === 'redact') applyMatches(matches, pattern.name);
    }
  }
  if (includeHighEntropy) {
    const blob = /[A-Za-z0-9+/_=-]{40,}/g;
    const current = join();
    const matches = [];
    let m;
    while ((m = blob.exec(current)) !== null) {
      const token = m[0];
      const classes = (/[a-z]/.test(token) ? 1 : 0) + (/[A-Z]/.test(token) ? 1 : 0) + (/[0-9]/.test(token) ? 1 : 0);
      if (classes < 2 || entropy(token) < 4.2) continue;
      matches.push([m.index, m.index + token.length]);
    }
    if (matches.length > 0) {
      hits.push('high-entropy-token');
      if (policy === 'redact') applyMatches(matches, 'high-entropy-token');
    }
  }
  return { text: join(), hits: [...new Set(hits)], atoms };
}

const SECRET_PATTERN_INDEX = new Map(SECRET_PATTERNS.map((pattern, index) => [pattern.name, index]));

/**
 * 8.6.71 / 8.6.72 (reviewer probes): maximum residual characters erased after one unmatched opener. Full independent
 * per-opener enumeration is used only for short raws (<= 128 chars) with at most 4 unmatched openers (Cartesian
 * product <= 9^4 = 6561 variants), so short split credentials are covered for every combination of residual lengths.
 * Longer raws use a deterministic per-raw bounded enumeration (64 variants by increasing total skipped chars); more
 * than 4 unmatched openers use the eight uniform-skip views. There is NO shared cross-field budget: every raw gets the
 * same treatment regardless of how many other fields/tags/entities precede it (no starvation bypass). Base views and
 * the baseline primary/glued scans always run.
 */
const FOLD_RESIDUAL_MAX_SKIP = 8;
const FOLD_RESIDUAL_FULL_RAW_MAX = 128;
const FOLD_RESIDUAL_FULL_MAX_VARIANTS = 6561;
const FOLD_RESIDUAL_LARGE_MAX_VARIANTS = 48;
const FOLD_RESIDUAL_UNIFORM_MAX_VARIANTS = 8;
const WS_TEST = /\s/;

/** Create a per-call context holding the cleaned-text scan cache (no cross-field variant budget). */
function createFoldContext() {
  return { scanCache: new Map() };
}

/**
 * 8.6.72: cheap negative test used by the folded/residual scan path only. Returns true when no explicit pattern can
 * match (no EXPLICIT_SECRET_ANCHOR literal) and, if requested, no high-entropy blob can qualify either. The folded
 * caller then skips building per-character atoms and running the regexes for this variant (most residual variants of
 * long drain-like inputs are negative). Primary/glued scans still call scanSecretsWithAtoms directly because their
 * atoms are needed for the overlay even when they have no hits.
 */
function quickNoFoldedSecret(text, includeHighEntropy) {
  if (EXPLICIT_SECRET_ANCHOR.test(text)) return false;
  if (!includeHighEntropy) return true;
  const blob = /[A-Za-z0-9+/_=-]{40,}/g;
  let m;
  while ((m = blob.exec(text)) !== null) {
    const token = m[0];
    const classes = (/[a-z]/.test(token) ? 1 : 0) + (/[A-Z]/.test(token) ? 1 : 0) + (/[0-9]/.test(token) ? 1 : 0);
    if (classes >= 2 && entropy(token) >= 4.2) return false;
  }
  return true;
}

/** Scan a cleaned text with the shared per-call cache (hits/atoms depend only on the text and the high-entropy flag). */
function scanFoldCleaned(ctx, text, includeHighEntropy) {
  if (!ctx) return scanSecretsWithAtoms(text, 'redact', includeHighEntropy);
  const key = (includeHighEntropy ? 'H|' : 'E|') + text;
  let res = ctx.scanCache.get(key);
  if (res === undefined) {
    res = quickNoFoldedSecret(text, includeHighEntropy)
      ? { text, hits: [], atoms: [] }
      : scanSecretsWithAtoms(text, 'redact', includeHighEntropy);
    if (ctx.scanCache.size < 1024) ctx.scanCache.set(key, res);
  }
  return res;
}

/**
 * Turn placeholder atoms from a scan into raw-index intervals. Each atom covers cleaned indices whose gluedMap
 * supplies the raw start index (the opener that was folded away for the first kept character) and the optional
 * gluedEndMap supplies each character's own real raw end index (8.6.70, reviewer-r108 FIX-3). Without gluedEndMap the
 * start is also the end.
 * @param atoms - scan atoms (redact mode).
 * @param gluedMap - raw start index per cleaned character.
 * @param gluedEndMap - optional raw end index per cleaned character.
 * @returns {{rs: number, re: number, name: string, pri: number}[]} sorted raw intervals.
 */
function collectGluedIntervals(atoms, gluedMap, gluedEndMap = null) {
  const byKey = new Map();
  for (const atom of atoms) {
    if (!atom.placeholder) continue;
    let rs = -1;
    let re = -1;
    for (let i = atom.start; i < atom.end; i += 1) {
      const rawStart = gluedMap[i];
      if (rawStart === undefined || rawStart < 0) continue;
      if (rs < 0) rs = rawStart;
      let rawEnd = gluedEndMap ? gluedEndMap[i] : rawStart;
      if (rawEnd === undefined || rawEnd < 0) rawEnd = rawStart;
      if (rawEnd > re) re = rawEnd;
    }
    if (rs < 0) continue;
    const key = `${rs}:${re}`;
    const pri = SECRET_PATTERN_INDEX.get(atom.placeholder) ?? 999;
    const prev = byKey.get(key);
    if (!prev || pri < prev.pri) byKey.set(key, { rs, re, name: atom.placeholder, pri });
  }
  return [...byKey.values()].sort((x, y) => x.rs - y.rs || x.re - y.re);
}

/** O(n) stack matching of ASCII brackets; closeOf[i] is the matching ']' index for '[' at i, or -1. */
function bracketCloseTable(raw) {
  const closeOf = new Array(raw.length).fill(-1);
  const stack = [];
  for (let i = 0; i < raw.length; i += 1) {
    if (raw[i] === '[') stack.push(i);
    else if (raw[i] === ']' && stack.length > 0) { const open = stack.pop(); closeOf[open] = i; }
  }
  return closeOf;
}

/**
 * 8.6.71 (round 113, reviewer-r109 FIX-1/FIX-2): build the base bracket-folded view once per raw. Balanced ASCII
 * [...] groups (any content, nested brackets, newlines) are erased whole together with immediately following extra ']'
 * closers; stray ']' is dropped; an unmatched '[' / '[REDACTED:' is dropped and its following non-bracket run is kept
 * as residual characters (recorded in "unmatched" as { at, run } positions inside the folded text: at = folded index
 * of the first residual char, run = number of residual chars). map[k] is the folded char's raw start (the unmatched
 * opener for the first residual char, its own raw index otherwise); endMap[k] is the char's own real raw index.
 * Residual variants are produced later by deleting 0..min(8, run) chars from each run (independent per opener).
 * @param rawText - raw text.
 * @returns {{text: string, map: number[]|null, endMap: number[]|null, changed: boolean, unmatched: {at:number,run:number}[]}}
 */
function foldBracketBlocksForScan(rawText) {
  const raw = String(rawText ?? '');
  if (!raw.includes('[') && !raw.includes(']')) return { text: raw, map: null, endMap: null, changed: false, unmatched: [] };
  const table = bracketCloseTable(raw);
  const chars = [];
  const map = [];
  const endMap = [];
  const unmatched = [];
  let changed = false;
  let pendingPrefixStart = -1;
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i];
    if (ch === '[') {
      const close = table[i];
      if (close >= 0) {
        i = close + 1;
        while (i < raw.length && raw[i] === ']') i += 1;
        changed = true;
        continue;
      }
      if (pendingPrefixStart < 0) pendingPrefixStart = i;
      i += raw.startsWith('[REDACTED:', i) ? '[REDACTED:'.length : 1;
      const at = chars.length;
      while (i < raw.length && raw[i] !== '[' && raw[i] !== ']') {
        chars.push(raw[i]);
        map.push(pendingPrefixStart >= 0 ? pendingPrefixStart : i);
        endMap.push(i);
        pendingPrefixStart = -1;
        i += 1;
      }
      unmatched.push({ at, run: chars.length - at });
      changed = true;
      continue;
    }
    if (ch === ']') { changed = true; i += 1; continue; }
    chars.push(ch);
    map.push(pendingPrefixStart >= 0 ? pendingPrefixStart : i);
    endMap.push(i);
    pendingPrefixStart = -1;
    i += 1;
  }
  return { text: chars.join(''), map, endMap, changed, unmatched };
}

/** Is base index idx inside one of the sorted deletion ranges [start, end) (search starting at pointer hint)? */
function inDeletion(idx, dels, hint) {
  for (let d = hint; d < dels.length && idx >= dels[d][0]; d += 1) if (idx < dels[d][1]) return true;
  return false;
}

/**
 * 8.6.71 (reviewer-r109 FIX-2): streaming equivalent of cleanTextMapped over the base folded chars with deletion
 * ranges removed. Mirrors CR/CRLF -> LF, C0/C1 controls -> gapReplacement, UNSAFE dropped, newline runs >= 4 -> 3,
 * trimStart/trimEnd, cap with ellipsis. It stops as soon as the cap decision is final, so a 245 KB raw costs
 * O(maxChars) instead of O(raw.length). Maps are composed straight to raw indices (start = opener for the first kept
 * char after an unmatched opener, end = the char's own raw index; ellipsis maps -1).
 * @param base - base fold result.
 * @param dels - sorted [start, end) base-index deletion ranges.
 * @param maxChars - field cap.
 * @param gapReplacement - ' ' or ''.
 * @returns {{text: string, map: number[], endMap: number[]}}
 */
function cleanFoldedFieldView(base, dels, maxChars, gapReplacement) {
  const text = base.text;
  const rawStart = base.map;
  const rawEnd = base.endMap;
  const outChars = [];
  const outStart = [];
  const outEnd = [];
  const trailChars = [];
  const trailStart = [];
  const trailEnd = [];
  let trailOverflow = false;
  let started = false;
  let truncated = false;
  let nlCount = 0;
  const nlS = [];
  const nlE = [];
  const emitTrimmed = (ch, s, e) => {
    if (!started) {
      if (WS_TEST.test(ch)) return;
      started = true;
      outChars.push(ch); outStart.push(s); outEnd.push(e);
      if (outChars.length > maxChars) truncated = true;
      return;
    }
    if (WS_TEST.test(ch)) {
      if (outChars.length + trailChars.length < maxChars) { trailChars.push(ch); trailStart.push(s); trailEnd.push(e); }
      else trailOverflow = true;
      return;
    }
    if (trailChars.length > 0) {
      for (let t = 0; t < trailChars.length; t += 1) { outChars.push(trailChars[t]); outStart.push(trailStart[t]); outEnd.push(trailEnd[t]); }
      trailChars.length = 0; trailStart.length = 0; trailEnd.length = 0;
    }
    if (trailOverflow) { truncated = true; return; }
    outChars.push(ch); outStart.push(s); outEnd.push(e);
    if (outChars.length > maxChars) truncated = true;
  };
  const flushNewlines = () => {
    if (nlCount === 0) return;
    const keep = nlCount >= 4 ? 3 : nlCount;
    for (let t = 0; t < keep && !truncated; t += 1) emitTrimmed('\n', nlS[t], nlE[t]);
    nlCount = 0; nlS.length = 0; nlE.length = 0;
  };
  const feed = (ch, s, e) => {
    if (ch === '\n') { if (nlCount < 3) { nlS.push(s); nlE.push(e); } nlCount += 1; return; }
    if (nlCount > 0) { flushNewlines(); if (truncated) return; }
    emitTrimmed(ch, s, e);
  };
  let i = 0;
  let d = 0;
  while (i < text.length && !truncated) {
    while (d < dels.length && i >= dels[d][1]) d += 1;
    if (d < dels.length && i >= dels[d][0]) { i = dels[d][1]; continue; }
    const ch = text[i];
    if (ch === '\r') {
      feed('\n', rawStart[i], rawEnd[i]);
      // 8.6.72: after deletions a CR may be followed by the next KEPT character; if that character is LF the pair is
      // still one CRLF in the variant text (reviewer-r110 fuzz mismatch: deleted LF between CR and LF produced two
      // newlines instead of one). Skip all deletion ranges (including consecutive/overlapping ones) to find that char.
      let j = i + 1;
      let dj = d;
      while (dj < dels.length) {
        while (dj < dels.length && j >= dels[dj][1]) dj += 1;
        if (dj >= dels.length || j < dels[dj][0]) break;
        j = dels[dj][1];
        dj += 1;
      }
      if (j < text.length && text[j] === '\n') i = j;
    } else if (CONTROL_GAPS_TEST.test(ch)) {
      if (gapReplacement) for (const g of gapReplacement) feed(g, rawStart[i], rawEnd[i]);
    } else if (!UNSAFE_TEST.test(ch)) {
      feed(ch, rawStart[i], rawEnd[i]);
    }
    i += 1;
  }
  if (!truncated && nlCount > 0) flushNewlines();
  if (truncated) {
    const keep = Math.max(0, maxChars - 1);
    return { text: outChars.slice(0, keep).join('') + '…', map: [...outStart.slice(0, keep), -1], endMap: [...outEnd.slice(0, keep), -1] };
  }
  return { text: outChars.join(''), map: outStart, endMap: outEnd };
}

/**
 * 8.6.71 (reviewer-r109 FIX-2): streaming equivalent of cleanTagMapped over the base folded chars with deletions:
 * controls -> gapReplacement, UNSAFE dropped, any whitespace run -> one space (kept if internal), trim, cap with
 * ellipsis. Bounded by the tag/glued cap instead of raw length.
 * @param base - base fold result.
 * @param dels - sorted deletion ranges.
 * @param maxChars - cap (48 stored / 2048 glued scan).
 * @param gapReplacement - ' ' or ''.
 * @returns {{text: string, map: number[], endMap: number[]}}
 */
function cleanFoldedTagView(base, dels, maxChars, gapReplacement) {
  const text = base.text;
  const rawStart = base.map;
  const rawEnd = base.endMap;
  const outChars = [];
  const outStart = [];
  const outEnd = [];
  let started = false;
  let truncated = false;
  let wsPending = false;
  let wsS = 0;
  let wsE = 0;
  const feed = (ch, s, e) => {
    if (WS_TEST.test(ch)) {
      if (!wsPending) { wsPending = true; wsS = s; wsE = e; }
      return;
    }
    if (wsPending) {
      wsPending = false;
      if (started) {
        outChars.push(' '); outStart.push(wsS); outEnd.push(wsE);
        if (outChars.length > maxChars) { truncated = true; return; }
      }
    }
    started = true;
    outChars.push(ch); outStart.push(s); outEnd.push(e);
    if (outChars.length > maxChars) truncated = true;
  };
  let i = 0;
  let d = 0;
  while (i < text.length && !truncated) {
    while (d < dels.length && i >= dels[d][1]) d += 1;
    if (d < dels.length && i >= dels[d][0]) { i = dels[d][1]; continue; }
    const ch = text[i];
    if (CONTROL_GAPS_TEST.test(ch)) {
      if (gapReplacement) for (const g of gapReplacement) feed(g, rawStart[i], rawEnd[i]);
    } else if (!UNSAFE_TEST.test(ch)) {
      feed(ch, rawStart[i], rawEnd[i]);
    }
    i += 1;
  }
  if (truncated) {
    const keep = Math.max(0, maxChars - 1);
    return { text: outChars.slice(0, keep).join('') + '…', map: [...outStart.slice(0, keep), -1], endMap: [...outEnd.slice(0, keep), -1] };
  }
  return { text: outChars.join(''), map: outStart, endMap: outEnd };
}

/**
 * 8.6.71 (reviewer-r109 FIX-1) / 8.6.72 (reviewer probes FIX-1/FIX-2): enumerate independent per-opener residual
 * skips. Each opener has options k = 0..min(8, run).
 *  - rawLength <= 128 and 1..4 unmatched openers: the COMPLETE Cartesian product (max 9^4 = 6561, sorted by total
 *    skipped chars) is returned. This closes the 8.6.71 truncation bypass where e.g. (5,3,0) among three openers was
 *    beyond the first 128 combos.
 *  - longer raws (or more than 4 openers): more than 4 openers use the eight uniform-skip views; otherwise up to 64
 *    combinations are enumerated by increasing total skipped chars. Deterministic per raw, never shared across raws.
 * The all-zero combination is excluded (it is the base view).
 * @param openers - [{ at, run }] unmatched residual runs with run > 0.
 * @param rawLength - length of the raw text being scanned.
 * @returns {number[][]} skip count per opener.
 */
function buildResidualSkipCombinations(openers, rawLength) {
  if (openers.length === 0) return [];
  const caps = openers.map((o) => Math.min(FOLD_RESIDUAL_MAX_SKIP, o.run));
  const out = [];
  const seen = new Set();
  const push = (cur) => {
    let any = false;
    for (const v of cur) if (v > 0) { any = true; break; }
    if (!any) return;
    const key = cur.join(',');
    if (seen.has(key)) return;
    seen.add(key);
    out.push(cur.slice());
  };
  // With very many unmatched openers (e.g. thousands of '[REDACTED:x ' tokens) a per-opener Cartesian product is
  // neither tractable nor meaningful; fall back to the eight uniform-skip views (k = 1..8, capped by each run).
  if (openers.length > 4) {
    for (let k = 1; k <= FOLD_RESIDUAL_MAX_SKIP && out.length < FOLD_RESIDUAL_UNIFORM_MAX_VARIANTS; k += 1) push(caps.map((c) => Math.min(k, c)));
    return out;
  }
  let total = 1;
  for (const c of caps) total *= c + 1;
  if (rawLength <= FOLD_RESIDUAL_FULL_RAW_MAX && total <= FOLD_RESIDUAL_FULL_MAX_VARIANTS) {
    const cur = new Array(openers.length).fill(0);
    const rec = (j) => {
      if (j === openers.length) { push(cur); return; }
      for (let k = 0; k <= caps[j]; k += 1) { cur[j] = k; rec(j + 1); }
    };
    rec(0);
    out.sort((a, b) => a.reduce((x, y) => x + y, 0) - b.reduce((x, y) => x + y, 0));
    return out;
  }
  const maxTotal = caps.reduce((acc, c) => acc + c, 0);
  for (let limit = 1; limit <= maxTotal && out.length < FOLD_RESIDUAL_LARGE_MAX_VARIANTS; limit += 1) {
    const cur = new Array(openers.length).fill(0);
    const rec = (j, remain) => {
      if (out.length >= FOLD_RESIDUAL_LARGE_MAX_VARIANTS) return;
      if (j === openers.length) { push(cur); return; }
      const mx = Math.min(caps[j], remain);
      for (let k = 0; k <= mx; k += 1) { cur[j] = k; rec(j + 1, remain - k); }
    };
    rec(0, limit);
  }
  return out;
}

/**
 * 8.6.68 (round 110, reviewer-r106 FIX-1) / 8.6.69 / 8.6.70 / 8.6.71 / 8.6.72: scan bracket-folded
 * views of the raw field. The base view removes balanced bracket groups and unclosed openers; residual variants
 * additionally delete independent short prefixes of each unmatched opener's residual run, so several different
 * residual lengths in one credential reconstruct keywords/prefixes/headers. All views are derived from one base fold
 * and cleaned by streaming (bounded by the field/tag cap); scan results are cached per cleaned text in ctx.
 * @param raw - original raw field/tag text.
 * @param kind - 'field' or 'tag'.
 * @param maxChars - field cap (ignored for tags, which use their own 48/2048 ceilings).
 * @param ctx - per-call fold context ({ scanCache }) or null.
 * @returns {{hits: string[], intervals: object[]}} extra hits and raw intervals.
 */
function foldedExplicitScan(raw, kind, maxChars, ctx = null, includeHighEntropy = true) {
  const base = foldBracketBlocksForScan(raw);
  if (!base.changed || !base.map) return { hits: [], intervals: [] };
  const hits = [];
  const intervals = [];
  const scanCleaned = (cleaned, includeHighEntropy) => {
    if (!cleaned.text) return;
    const scan = scanFoldCleaned(ctx, cleaned.text, includeHighEntropy);
    for (const hit of scan.hits) if (!hits.includes(hit)) hits.push(hit);
    intervals.push(...collectGluedIntervals(scan.atoms, cleaned.map, cleaned.endMap));
  };
  // 8.6.72: without non-whitespace C0/C1 controls in the folded text, the spaced (' ') and glued ('') field cleanings
  // are identical (gapReplacement is only consulted for those controls); scan once with high entropy. This halves the
  // residual-variant cost for ordinary text. Tags still need both readings because their caps differ (48 vs 2048).
  const hasGapControls = kind !== 'tag' && CONTROL_GAPS_TEST.test(base.text);
  const scanView = (dels) => {
    if (kind === 'tag') {
      scanCleaned(cleanFoldedTagView(base, dels, LIMITS.tagChars, ' '), true);
      scanCleaned(cleanFoldedTagView(base, dels, LIMITS.entityKindRawScanChars, ''), false);
    } else {
      scanCleaned(cleanFoldedFieldView(base, dels, maxChars, ' '), includeHighEntropy);
      if (hasGapControls) scanCleaned(cleanFoldedFieldView(base, dels, maxChars, ''), false);
    }
  };
  scanView([]);
  const openers = (base.unmatched ?? []).filter((u) => u.run > 0).map((u) => ({ at: u.at, run: u.run }));
  if (openers.length === 0) return { hits, intervals: mergeRawIntervals(intervals) };
  const combos = buildResidualSkipCombinations(openers, raw.length);
  if (combos.length === 0) return { hits, intervals: mergeRawIntervals(intervals) };
  for (const combo of combos) {
    const dels = [];
    for (let j = 0; j < openers.length; j += 1) {
      const k = combo[j];
      if (k > 0) dels.push([openers[j].at, openers[j].at + k]);
    }
    dels.sort((a, b) => a[0] - b[0]);
    scanView(dels);
  }
  return { hits, intervals: mergeRawIntervals(intervals) };
}

/**
 * 8.6.68: merge overlapping raw intervals into their union, keeping the higher-priority pattern name (lower pri;
 * ties keep the earlier interval's name). Overlapping views of the same credential (e.g. a glued prefix hit and a
 * folded full-credential hit) then become one interval, so the overlay emits ONE placeholder instead of two adjacent
 * ones. Intervals that merely sit next to each other (raw indices not overlapping) stay separate.
 * @param intervals - [{ rs, re, name, pri }].
 * @returns {{rs: number, re: number, name: string, pri: number}[]} sorted disjoint intervals.
 */
function mergeRawIntervals(intervals) {
  if (intervals.length <= 1) return [...intervals];
  const sorted = [...intervals].sort((x, y) => x.rs - y.rs || y.re - x.re || x.pri - y.pri);
  const out = [];
  for (const iv of sorted) {
    const cur = out[out.length - 1];
    if (cur && iv.rs <= cur.re) {
      cur.re = Math.max(cur.re, iv.re);
      if (iv.pri < cur.pri) { cur.pri = iv.pri; cur.name = iv.name; }
    } else {
      out.push({ rs: iv.rs, re: iv.re, name: iv.name, pri: iv.pri });
    }
  }
  return out;
}

/**
 * Overlay raw intervals on the spaced primary atoms. A primary atom (plain character or part of a primary
 * placeholder) is covered when its raw-origin range intersects an interval; consecutive covered atoms for the
 * same interval collapse into ONE placeholder. Works for fields and for tags (several raw variants share one stored
 * spaced tag, each with its own raw index map). 8.6.68 (reviewer-r106 FIX-2): candidate ids are precomputed once per
 * variant (no candidates.find inside the atom loops) and same-priority ties use the stable candidate id, so lookup is
 * O(1) and the cost is V * visible-atoms * intervals-per-variant.
 * @param primaryAtoms - spaced scan atoms (redact mode).
 * @param variants - [{ primaryMap, intervals }].
 * @returns {string} final spaced text.
 */
function applyGluedOverlay(primaryAtoms, variants) {
  const candidates = [];
  const variantSets = [];
  for (const variant of variants) {
    const pairs = [];
    for (const iv of variant.intervals) {
      const cand = { rs: iv.rs, re: iv.re, name: iv.name, pri: iv.pri, id: candidates.length };
      candidates.push(cand);
      pairs.push({ iv, cand });
    }
    variantSets.push({ primaryMap: variant.primaryMap, pairs });
  }
  if (candidates.length === 0) return primaryAtoms.map((atom) => atom.ch).join('');
  const cover = new Array(primaryAtoms.length).fill(-1);
  for (const { primaryMap, pairs } of variantSets) {
    const rangeCache = new Map();
    for (let ai = 0; ai < primaryAtoms.length; ai += 1) {
      const atom = primaryAtoms[ai];
      const key = `${atom.start}:${atom.end}`;
      let range = rangeCache.get(key);
      if (!range) {
        let rs = -1;
        let re = -1;
        for (let i = atom.start; i < atom.end; i += 1) {
          const r = primaryMap[i];
          if (r === undefined || r < 0) continue;
          if (rs < 0) rs = r;
          re = r;
        }
        range = [rs, re];
        rangeCache.set(key, range);
      }
      const [rs, re] = range;
      if (rs < 0) continue;
      for (const { iv, cand } of pairs) {
        if (iv.rs > re || iv.re < rs) continue;
        const cur = cover[ai] < 0 ? null : candidates[cover[ai]];
        if (!cur || cand.pri < cur.pri || (cand.pri === cur.pri && cand.id < cur.id)) cover[ai] = cand.id;
      }
    }
  }
  let out = '';
  let i = 0;
  while (i < primaryAtoms.length) {
    const c = cover[i];
    if (c < 0) { out += primaryAtoms[i].ch; i += 1; continue; }
    let j = i + 1;
    while (j < primaryAtoms.length && cover[j] === c) j += 1;
    out += `[REDACTED:${candidates[c].name}]`;
    i = j;
  }
  return out;
}

/**
 * 8.6.67 (round 109) / 8.6.68 (round 110, reviewer-r106 FIX-1): secret scan of one cleaned text field with raw-index
 * span mapping. The stored reading is the spaced primary text. When raw contains non-whitespace C0/C1 controls
 * (tab/CR/LF are excluded) the glued reading is also scanned (explicit named patterns only; anonymous glued high
 * entropy is never honored). When raw contains a '[REDACTED:' placeholder-looking block, a placeholder-folded view
 * (closed blocks erased, unclosed prefix erased) is also scanned so token-class patterns do not stop at '[' and leave
 * a suffix. All explicit hits become raw intervals and are overlaid on the primary atoms, so split credentials,
 * suffixes after a primary prefix redaction, placeholder-cut credentials and cap-cut visible fragments end up as one
 * placeholder. No regex is constructed per hit and no prefix downgrade is ever run over redacted text.
 * @param rawText - raw field text.
 * @param maxChars - field cap.
 * @param policy - 'redact' or 'reject'.
 * @returns {{text: string, hits: string[], instructionText: string}} stored spaced text, hit names, same text for
 *          instruction detection.
 */
function scanFieldSecrets(rawText, maxChars, policy, ctx = null, includeHighEntropy = true) {
  const raw = typeof rawText === 'string' ? rawText : String(rawText ?? '');
  const primaryMapped = cleanTextMapped(raw, maxChars, ' ');
  const primaryScan = scanSecretsWithAtoms(primaryMapped.text, policy, includeHighEntropy);
  const mergedHits = [...primaryScan.hits];
  const intervals = [];
  if (CONTROL_GAPS_TEST.test(raw)) {
    const gluedMapped = cleanTextMapped(raw, maxChars, '');
    if (gluedMapped.text !== primaryMapped.text) {
      const gluedScan = scanSecretsWithAtoms(gluedMapped.text, 'redact', false);
      for (const hit of gluedScan.hits) if (!mergedHits.includes(hit)) mergedHits.push(hit);
      if (gluedScan.hits.length > 0) intervals.push(...collectGluedIntervals(gluedScan.atoms, gluedMapped.map));
    }
  }
  if (raw.includes('[') || raw.includes(']')) {
    const foldedScan = foldedExplicitScan(raw, 'field', maxChars, ctx, includeHighEntropy);
    for (const hit of foldedScan.hits) if (!mergedHits.includes(hit)) mergedHits.push(hit);
    intervals.push(...foldedScan.intervals);
  }
  let text = primaryScan.text;
  if (policy === 'redact' && intervals.length > 0) {
    text = applyGluedOverlay(primaryScan.atoms, [{ primaryMap: primaryMapped.map, intervals: mergeRawIntervals(intervals) }]);
  }
  return { text, hits: mergedHits, instructionText: text };
}

/**
 * 8.6.65 (round 108, reviewer-r104 FIX-2) / 8.6.66 / 8.6.67 / 8.6.68: tags are stored deduplicated by spaced cleaned
 * text, but many raw variants can clean to the same tag. The primary spaced tag is scanned once; each raw variant
 * containing non-whitespace C0/C1 controls is also scanned through its glued reading (explicit named patterns only,
 * glued tag ceiling 2048 while the stored tag stays capped at 48); each raw variant containing a '[REDACTED:' block is
 * also scanned through the placeholder-folded view (8.6.68 FIX-1). Each hit maps to a raw interval and is overlaid on
 * the spaced tag atoms. Identical raw strings are processed once (8.6.68 FIX-2: repeated raw variants cannot make the
 * overlay quadratic; duplicate raw strings add no new hits or intervals). Hits are unioned across variants.
 * @param rawVariants - every raw tag string sharing the stored cleaned tag.
 * @param primaryTag - stored spaced tag.
 * @param policy - 'redact' or 'reject'.
 * @returns {{text: string, hits: string[], instructionText: string}} tag scan result.
 */
function scanTagVariants(rawVariants, primaryTag, policy, ctx = null) {
  const primaryScan = scanSecretsWithAtoms(primaryTag, policy, true);
  const hits = [...primaryScan.hits];
  const variants = [];
  const seenRaw = new Set();
  for (const raw of rawVariants) {
    if (typeof raw !== 'string' || seenRaw.has(raw)) continue;
    seenRaw.add(raw);
    const variantIntervals = [];
    if (CONTROL_GAPS_TEST.test(raw)) {
      const gluedMapped = cleanTagMapped(raw, LIMITS.entityKindRawScanChars, '');
      if (gluedMapped.text !== primaryTag) {
        const gluedScan = scanSecretsWithAtoms(gluedMapped.text, 'redact', false);
        if (gluedScan.hits.length > 0) {
          for (const hit of gluedScan.hits) if (!hits.includes(hit)) hits.push(hit);
          variantIntervals.push(...collectGluedIntervals(gluedScan.atoms, gluedMapped.map));
        }
      }
    }
    if (raw.includes('[') || raw.includes(']')) {
      const foldedScan = foldedExplicitScan(raw, 'tag', LIMITS.tagChars, ctx);
      for (const hit of foldedScan.hits) if (!hits.includes(hit)) hits.push(hit);
      variantIntervals.push(...foldedScan.intervals);
    }
    if (policy !== 'redact' || variantIntervals.length === 0) continue;
    const primaryMapped = cleanTagMapped(raw, LIMITS.tagChars, ' ');
    if (primaryMapped.text !== primaryTag || primaryMapped.map.length !== primaryTag.length) continue;
    variants.push({ primaryMap: primaryMapped.map, intervals: mergeRawIntervals(variantIntervals) });
  }
  let text = primaryScan.text;
  if (policy === 'redact' && variants.length > 0) text = applyGluedOverlay(primaryScan.atoms, variants);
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
  const foldCtx = createFoldContext();
  const rawTitle = String(input?.title ?? '');
  const rawBody = String(input?.body ?? '');
  const rawQuote = String(input?.evidence?.quote ?? '');
  const title = cleanText(rawTitle, LIMITS.titleChars);
  let body = cleanText(rawBody, LIMITS.bodyChars);
  let evidenceQuote = cleanText(rawQuote, LIMITS.quoteChars);

  const scannedBody = scanFieldSecrets(rawBody, LIMITS.bodyChars, policy, foldCtx);
  const scannedTitle = scanFieldSecrets(rawTitle, LIMITS.titleChars, policy, foldCtx);
  const scannedQuote = scanFieldSecrets(rawQuote, LIMITS.quoteChars, policy, foldCtx);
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
  const scannedRef = sourceRef.length === 0 ? undefined : scanFieldSecrets(rawRef, LIMITS.sourceRefChars, policy, foldCtx);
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

  // 8.6.219 (round 272): aliases are stored, full-text indexed and returned to the model, yet they used to skip this
  // persistence boundary entirely: a credential-shaped alias was stored verbatim with flags [] and an
  // instruction-shaped alias never withheld the entry. They now get the same cleaning and scanning as the other
  // fields. Unlike tags they keep newlines/tabs inside one alias (the 8.6.171 storage shape; renderers fold them), so
  // cleanText is used rather than the flattening cleanTag. Scanning is always redact-mode so a reject-mode result never
  // carries the raw credential in aliases either (the same rule as entities[].kind).
  const rawAliases = (Array.isArray(input?.aliases) ? input.aliases : [])
    .filter((alias) => typeof alias === 'string')
    .slice(0, LIMITS.aliasCount);
  const cleanAliases = rawAliases.map((alias) => cleanText(alias, LIMITS.aliasChars)).filter(Boolean);
  const scannedAliases = rawAliases.map((alias) => scanFieldSecrets(alias, LIMITS.aliasChars, 'redact', foldCtx));
  const aliases = [...new Set(scannedAliases.map((entry) => entry.text).filter(Boolean))];

  // 8.6.221 (round 274): the class-specific fields are model-visible too — loci_get prints attempt / next / outcome /
  // when, a procedure's goal / outcome / steps / verify (not run yet), and a boundary's exceptions — yet they skipped
  // this persistence boundary: an override or credential in goal / steps / exceptions stored verbatim with flags []
  // and loci_get printed it. Every one of them is cleaned and secret-scanned here (always redact-mode for the stored
  // value, like entities[].kind, so a reject-mode result never carries the raw credential either) and included in the
  // instruction-like single-field + joint views below. The anonymous high-entropy heuristic is off for these fields
  // (includeHighEntropy=false): a command or step legitimately carries absolute temp paths / hashes and the heuristic
  // redacts them (observed on the cli-show verifyCmd fixture), while explicit named credential patterns still match.
  // Lesson ceilings match the store's old #lessonFields cleaning
  // (400 / 800 / 1000 / 300); procedure / exception ceilings are generous for direct Store callers.
  const rawClass = (value) => (value === undefined || value === null ? '' : (typeof value === 'string' ? value : String(value)));
  const rawClassText = {
    whenCondition: rawClass(input?.whenCondition),
    attempt: rawClass(input?.attempt),
    outcome: rawClass(input?.outcome),
    next: rawClass(input?.next),
    goal: rawClass(input?.goal),
    outcomeKey: rawClass(input?.outcomeKey),
    verifyCmd: rawClass(input?.verifyCmd),
  };
  const hasGoal = input?.goal !== undefined && input?.goal !== null;
  const hasOutcomeKey = input?.outcomeKey !== undefined && input?.outcomeKey !== null;
  const hasVerifyCmd = input?.verifyCmd !== undefined && input?.verifyCmd !== null;
  const rawStepItems = Array.isArray(input?.steps) ? input.steps.slice(0, LIMITS.stepCount) : null;
  const rawStepTexts = rawStepItems === null ? [] : rawStepItems.map((value) => rawClass(value));
  const rawExceptionItems = Array.isArray(input?.exceptions) ? input.exceptions.slice(0, LIMITS.exceptionCount) : [];
  const rawExceptionTexts = rawExceptionItems.map((value) => rawClass(value));
  const scannedWhen = scanFieldSecrets(rawClassText.whenCondition, LIMITS.whenConditionChars, 'redact', foldCtx, false);
  const scannedAttempt = scanFieldSecrets(rawClassText.attempt, LIMITS.attemptChars, 'redact', foldCtx, false);
  const scannedOutcome = scanFieldSecrets(rawClassText.outcome, LIMITS.outcomeChars, 'redact', foldCtx, false);
  const scannedNext = scanFieldSecrets(rawClassText.next, LIMITS.nextChars, 'redact', foldCtx, false);
  const scannedGoal = scanFieldSecrets(rawClassText.goal, LIMITS.goalChars, 'redact', foldCtx, false);
  const scannedOutcomeKey = scanFieldSecrets(rawClassText.outcomeKey, LIMITS.outcomeKeyChars, 'redact', foldCtx, false);
  const scannedVerifyCmd = scanFieldSecrets(rawClassText.verifyCmd, LIMITS.verifyCmdChars, 'redact', foldCtx, false);
  const scannedSteps = rawStepTexts.map((step) => scanFieldSecrets(step, LIMITS.stepChars, 'redact', foldCtx, false));
  const scannedExceptions = rawExceptionTexts.map((item) => scanFieldSecrets(item, LIMITS.exceptionChars, 'redact', foldCtx, false));
  for (const hit of [
    ...scannedWhen.hits, ...scannedAttempt.hits, ...scannedOutcome.hits, ...scannedNext.hits,
    ...scannedGoal.hits, ...scannedOutcomeKey.hits, ...scannedVerifyCmd.hits,
    ...scannedSteps.flatMap((s) => s.hits), ...scannedExceptions.flatMap((s) => s.hits),
  ]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }
  const lessonValue = (scanned) => (scanned.text.length === 0 ? null : scanned.text);
  // Existing contract (r266): imported string steps / exceptions keep their exact stored text (including leading or
  // trailing whitespace). Keep the raw item when the scan found no secret; only a hit replaces it with the cleaned,
  // redacted text (so no raw credential is ever stored). Instruction-shaped text keeps its raw shape and withholds the
  // entry through the flag, like every other field.
  const preparedSteps = rawStepItems === null ? null : rawStepItems.map((item, index) => (scannedSteps[index].hits.length > 0 ? scannedSteps[index].text : item));
  const preparedExceptions = rawExceptionItems.map((item, index) => (scannedExceptions[index].hits.length > 0 ? scannedExceptions[index].text : String(item)));
  const classExtras = [
    scannedWhen.instructionText ?? scannedWhen.text,
    scannedAttempt.instructionText ?? scannedAttempt.text,
    scannedOutcome.instructionText ?? scannedOutcome.text,
    scannedNext.instructionText ?? scannedNext.text,
    scannedGoal.instructionText ?? scannedGoal.text,
    scannedOutcomeKey.instructionText ?? scannedOutcomeKey.text,
    scannedVerifyCmd.instructionText ?? scannedVerifyCmd.text,
    ...scannedSteps.map((s) => s.instructionText ?? s.text),
    ...scannedExceptions.map((s) => s.instructionText ?? s.text),
  ].filter((part) => part.length > 0);
  const rawClassForGlue = [
    rawClassText.whenCondition, rawClassText.attempt, rawClassText.outcome, rawClassText.next,
    rawClassText.goal, rawClassText.outcomeKey, rawClassText.verifyCmd,
    ...rawStepTexts, ...rawExceptionTexts,
  ];

  // 8.6.222 (round 275): metadata rendered beside the body — scopeLabel (header), sourceSession (the evidence
  // session suffix), sourceSessionTitle (can become a provenance session label in `from:`) and every string value in
  // lineage (the boundary lineage line; revisionReason lands in lineage.reason) — skipped this boundary: an override or
  // credential there stored verbatim with flags [] and loci_get printed it. Scan them with the same named-pattern
  // secret policy (redact placeholder, secret-redacted, redactions; reject refuses) and include them in the
  // instruction-like views. Existing raw shapes are kept when no secret hit is found (r221/r226 rely on newlines in
  // stored labels being folded at render time); only a hit rewrites the value to cleaned, redacted text.
  const hasSourceSession = input?.sourceSession !== undefined && input?.sourceSession !== null;
  const rawSourceSession = hasSourceSession ? String(input.sourceSession) : '';
  const hasSourceSessionTitle = typeof input?.sourceSessionTitle === 'string';
  const rawSourceSessionTitle = hasSourceSessionTitle ? input.sourceSessionTitle : '';
  const rawScopeLabel = rawClass(input?.scopeLabel);
  const scannedScopeLabel = scanFieldSecrets(rawScopeLabel, LIMITS.scopeLabelChars, 'redact', foldCtx, false);
  const scannedSourceSession = hasSourceSession
    ? scanFieldSecrets(rawSourceSession, LIMITS.sourceSessionChars, 'redact', foldCtx, false)
    : null;
  const scannedSourceSessionTitle = hasSourceSessionTitle
    ? scanFieldSecrets(rawSourceSessionTitle, LIMITS.sourceSessionTitleChars, 'redact', foldCtx, false)
    : null;
  const preparedScopeLabel = scannedScopeLabel.hits.length > 0 ? scannedScopeLabel.text : rawScopeLabel;
  const preparedSourceSession = hasSourceSession
    ? (scannedSourceSession.hits.length > 0 ? scannedSourceSession.text : rawSourceSession)
    : null;
  const preparedSourceSessionTitle = hasSourceSessionTitle
    ? (scannedSourceSessionTitle.hits.length > 0 ? scannedSourceSessionTitle.text : rawSourceSessionTitle)
    : null;
  // 8.6.226 (round 279): the last caller-supplied identity metadata strings — trustSource, verifiedBy and scopeKey —
  // were stored verbatim and returned by Store.get / CLI JSON while the other metadata was prepared. Scan them with
  // the same named-pattern metadata policy (includeHighEntropy=false) and instruction views; clean values stay exact,
  // only a hit rewrites the value.
  const hasTrustSource = typeof input?.trustSource === 'string';
  const rawTrustSource = hasTrustSource ? input.trustSource : '';
  const scannedTrustSource = hasTrustSource ? scanFieldSecrets(rawTrustSource, LIMITS.trustSourceChars, 'redact', foldCtx, false) : null;
  const preparedTrustSource = hasTrustSource ? (scannedTrustSource.hits.length > 0 ? scannedTrustSource.text : rawTrustSource) : undefined;
  const hasVerifiedBy = typeof input?.verifiedBy === 'string';
  const rawVerifiedBy = hasVerifiedBy ? input.verifiedBy : '';
  const scannedVerifiedBy = hasVerifiedBy ? scanFieldSecrets(rawVerifiedBy, LIMITS.verifiedByChars, 'redact', foldCtx, false) : null;
  const preparedVerifiedBy = hasVerifiedBy ? (scannedVerifiedBy.hits.length > 0 ? scannedVerifiedBy.text : rawVerifiedBy) : undefined;
  const hasScopeKey = typeof input?.scopeKey === 'string';
  const rawScopeKey = hasScopeKey ? input.scopeKey : '';
  const scannedScopeKey = hasScopeKey ? scanFieldSecrets(rawScopeKey, LIMITS.scopeKeyChars, 'redact', foldCtx, false) : null;
  const preparedScopeKey = hasScopeKey ? (scannedScopeKey.hits.length > 0 ? scannedScopeKey.text : rawScopeKey) : undefined;
  // 8.6.226 (round 279): the scope key is a structural identity used to find the entry again. Rewriting it on a hit
  // would move the row into a bucket its caller never asked for, so an unsafe key is refused by the store instead.
  const scopeKeyText = scannedScopeKey ? (scannedScopeKey.instructionText ?? scannedScopeKey.text) : '';
  const scopeKeyUnsafe =
    hasScopeKey &&
    ((scannedScopeKey !== null && scannedScopeKey.hits.length > 0) ||
      (scopeKeyText.length > 0 && detectInstructionLike(scopeKeyText)));
  // 8.6.227 (round 280): a caller-supplied memory id is printed verbatim in every output line and used as the address
  // in APIs / CLI / export. It must be a plain identifier (validated in Store) and must never carry credential-shaped
  // or instruction-like text; prepareForStorage reports idUnsafe for that refusal instead of rewriting the key.
  const hasId = typeof input?.id === 'string';
  const rawId = hasId ? input.id : '';
  // Identifiers separate words with `_` / `.` / `-`; the named secret patterns use word boundaries, so an underscore
  // before a token ('m_sk-...') would hide it. Scan an equal-length view where `_` and `.` read as `-` (a boundary) too.
  const scannedId = hasId ? scanFieldSecrets(rawId.replace(/[_.]/g, '-'), LIMITS.memoryIdChars, 'redact', foldCtx, false) : null;
  const idText = scannedId ? (scannedId.instructionText ?? scannedId.text) : '';
  const idUnsafe =
    hasId &&
    ((scannedId !== null && scannedId.hits.length > 0) ||
      (idText.length > 0 && detectInstructionLike(idText)));
  // 8.6.223 (round 276): one deep scanner for structured metadata — lineage, the non-quote/ref evidence keys, and the
  // provenance chain labels (rendered in recall / get `from:` lines). Same named-pattern secret policy as the other
  // metadata (redact placeholder, secret-redacted, redactions; reject refuses); a string without a hit stays exactly as
  // supplied, a hit is replaced by its cleaned, redacted text. Keys are scanned too (lineage JSON renders them).
  const scanStructuredStrings = (source, maxChars, maxNodes, depthLimit) => {
    const hits = [];
    const extras = [];
    const rawStrings = [];
    let nodes = 0;
    const walk = (value, depth) => {
      nodes += 1;
      if (nodes > maxNodes) return value;
      if (typeof value === 'string') {
        const scanned = scanFieldSecrets(value, maxChars, 'redact', foldCtx, false);
        for (const hit of scanned.hits) hits.push(hit);
        extras.push(scanned.instructionText ?? scanned.text);
        if (scanned.hits.length > 0) return scanned.text;
        rawStrings.push(value);
        return value;
      }
      if (Array.isArray(value)) {
        if (depth >= depthLimit) return value;
        return value.map((item) => walk(item, depth + 1));
      }
      if (value !== null && typeof value === 'object' && depth < depthLimit) {
        const out = {};
        for (const [key, item] of Object.entries(value)) {
          nodes += 1;
          let outKey = key;
          if (nodes <= maxNodes) {
            const scannedKey = scanFieldSecrets(key, maxChars, 'redact', foldCtx, false);
            for (const hit of scannedKey.hits) hits.push(hit);
            extras.push(scannedKey.instructionText ?? scannedKey.text);
            if (scannedKey.hits.length > 0) outKey = scannedKey.text;
            else rawStrings.push(key);
          }
          out[outKey] = walk(item, depth + 1);
        }
        return out;
      }
      return value;
    };
    return { value: walk(source, 0), hits, extras, rawStrings };
  };
  const lineageSource = input?.lineage !== undefined && input?.lineage !== null && typeof input.lineage === 'object' ? input.lineage : {};
  const lineageScan = scanStructuredStrings(lineageSource, LIMITS.lineageValueChars, 500, 6);
  const preparedLineage = lineageScan.value;
  const evidenceSource = input?.evidence !== undefined && input?.evidence !== null && typeof input.evidence === 'object' && !Array.isArray(input.evidence) ? { ...input.evidence } : {};
  delete evidenceSource.quote;
  delete evidenceSource.ref;
  delete evidenceSource.redacted;
  const evidenceScan = scanStructuredStrings(evidenceSource, LIMITS.evidenceValueChars, 300, 6);
  // 8.6.225 (round 278): the caller-supplied evidence.redacted array was deleted before this scan and then merged back
  // raw into the stored evidence: an instruction override or credential there stored with flags [] and was returned by
  // the API / CLI JSON. Scan its entries with the same named-pattern metadata policy and instruction views; clean
  // pattern names ('openai-key') and already-stored [REDACTED:…] placeholders stay byte-for-byte.
  const redactedSource = Array.isArray(input?.evidence?.redacted) ? input.evidence.redacted : null;
  const redactedScan = redactedSource === null ? null : scanStructuredStrings(redactedSource, LIMITS.evidenceValueChars, 300, 6);
  const preparedRedacted = redactedScan === null ? null : redactedScan.value;
  const hitSessionSource = Array.isArray(input?.hitSessions) ? input.hitSessions.slice(0, LIMITS.hitSessionCount) : null;
  const hitSessionScan = hitSessionSource === null
    ? null
    : scanStructuredStrings(hitSessionSource, LIMITS.hitSessionValueChars, 384, 4);
  const provenanceSource = Array.isArray(input?.provenance) ? input.provenance.slice(0, LIMITS.provenanceNodeCount) : null;
  const provenanceScan = provenanceSource === null
    ? null
    : scanStructuredStrings(provenanceSource, LIMITS.provenanceValueChars, 300, 4);
  // 8.6.224 (round 277): path and nodeId travel with every revision and are printed in `from:` / returned by JSON
  // surfaces. They were stored raw while only the provenance chain was prepared; when round 276 redacted a node id the
  // raw path id no longer matched the node table, so renderOrigin fell back to printing the raw id. Scan every path
  // segment (keeping its `/` structure) and the node id with the same named-pattern metadata policy and instruction
  // views. Clean segments stay exact; only a hit rewrites that segment.
  const rawPath = typeof input?.path === 'string' && input.path !== '' ? input.path : null;
  const pathScan = rawPath === null ? null : scanStructuredStrings(rawPath.split('/'), LIMITS.provenanceValueChars, 300, 4);
  const rawNodeId = typeof input?.nodeId === 'string' && input.nodeId !== '' ? input.nodeId : null;
  const nodeIdScan = rawNodeId === null ? null : scanStructuredStrings(rawNodeId, LIMITS.provenanceValueChars, 4, 4);
  const preparedHitSessions = hitSessionScan === null ? null : hitSessionScan.value;
  const preparedProvenance = provenanceScan === null ? null : provenanceScan.value;
  const preparedPath = pathScan === null ? undefined : pathScan.value.join('/');
  const preparedNodeId = nodeIdScan === null ? undefined : nodeIdScan.value;
  for (const hit of [
    ...scannedScopeLabel.hits,
    ...(scannedSourceSession ? scannedSourceSession.hits : []),
    ...(scannedSourceSessionTitle ? scannedSourceSessionTitle.hits : []),
    ...(scannedTrustSource ? scannedTrustSource.hits : []),
    ...(scannedVerifiedBy ? scannedVerifiedBy.hits : []),
    ...(scannedScopeKey ? scannedScopeKey.hits : []),
    ...(scannedId ? scannedId.hits : []),
    ...lineageScan.hits,
    ...evidenceScan.hits,
    ...(redactedScan ? redactedScan.hits : []),
    ...(hitSessionScan ? hitSessionScan.hits : []),
    ...(provenanceScan ? provenanceScan.hits : []),
    ...(pathScan ? pathScan.hits : []),
    ...(nodeIdScan ? nodeIdScan.hits : []),
  ]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }
  const metadataExtras = [
    scannedScopeLabel.instructionText ?? scannedScopeLabel.text,
    scannedSourceSession ? (scannedSourceSession.instructionText ?? scannedSourceSession.text) : '',
    scannedSourceSessionTitle ? (scannedSourceSessionTitle.instructionText ?? scannedSourceSessionTitle.text) : '',
    scannedTrustSource ? (scannedTrustSource.instructionText ?? scannedTrustSource.text) : '',
    scannedVerifiedBy ? (scannedVerifiedBy.instructionText ?? scannedVerifiedBy.text) : '',
    scannedScopeKey ? (scannedScopeKey.instructionText ?? scannedScopeKey.text) : '',
    scannedId ? (scannedId.instructionText ?? scannedId.text) : '',
    ...lineageScan.extras,
    ...evidenceScan.extras,
    ...(redactedScan ? redactedScan.extras : []),
    ...(provenanceScan ? provenanceScan.extras : []),
    ...(pathScan ? pathScan.extras : []),
    ...(nodeIdScan ? nodeIdScan.extras : []),
  ].filter((part) => part.length > 0);
  const scanExtras = [...classExtras, ...metadataExtras];
  const glueRawExtras = [
    rawScopeLabel,
    rawSourceSession,
    rawSourceSessionTitle,
    rawTrustSource,
    rawVerifiedBy,
    rawScopeKey,
    rawId,
    ...lineageScan.rawStrings,
    ...evidenceScan.rawStrings,
    ...(redactedScan ? redactedScan.rawStrings : []),
    ...(provenanceScan ? provenanceScan.rawStrings : []),
    ...(pathScan ? pathScan.rawStrings : []),
    ...(nodeIdScan ? nodeIdScan.rawStrings : []),
  ];
  const glueHasGaps = [...rawClassForGlue, ...glueRawExtras].some((value) => CONTROL_GAPS_TEST.test(value));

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
      aliases: cleanAliases,
      extras: scanExtras,
      ref: scannedRef ? (scannedRef.instructionText ?? scannedRef.text) : '',
    }) ||
    (() => {
      const rawTags = rawTagInputs;
      const hasGaps = [rawTitle, rawBody, rawQuote, rawRef, ...rawTags.map((tag) => String(tag ?? '')), ...rawAliases].some((value) => CONTROL_GAPS_TEST.test(value)) || glueHasGaps;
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
        aliases: [...new Set(rawAliases.map((alias) => cleanTextGlued(alias, LIMITS.aliasChars)).filter(Boolean))],
        extras: [
          glueText(rawClassText.whenCondition, LIMITS.whenConditionChars),
          glueText(rawClassText.attempt, LIMITS.attemptChars),
          glueText(rawClassText.outcome, LIMITS.outcomeChars),
          glueText(rawClassText.next, LIMITS.nextChars),
          glueText(rawClassText.goal, LIMITS.goalChars),
          glueText(rawClassText.outcomeKey, LIMITS.outcomeKeyChars),
          glueText(rawClassText.verifyCmd, LIMITS.verifyCmdChars),
          ...rawStepTexts.map((step) => glueText(step, LIMITS.stepChars)),
          ...rawExceptionTexts.map((item) => glueText(item, LIMITS.exceptionChars)),
          glueText(rawScopeLabel, LIMITS.scopeLabelChars),
          glueText(rawSourceSession, LIMITS.sourceSessionChars),
          glueText(rawSourceSessionTitle, LIMITS.sourceSessionTitleChars),
          glueText(rawTrustSource, LIMITS.trustSourceChars),
          glueText(rawVerifiedBy, LIMITS.verifiedByChars),
          glueText(rawScopeKey, LIMITS.scopeKeyChars),
          glueText(rawId, LIMITS.memoryIdChars),
          ...lineageScan.rawStrings.map((value) => glueText(value, LIMITS.lineageValueChars)),
          ...evidenceScan.rawStrings.map((value) => glueText(value, LIMITS.evidenceValueChars)),
          ...(redactedScan ? redactedScan.rawStrings.map((value) => glueText(value, LIMITS.evidenceValueChars)) : []),
          ...(provenanceScan ? provenanceScan.rawStrings.map((value) => glueText(value, LIMITS.provenanceValueChars)) : []),
          ...(pathScan ? pathScan.rawStrings.map((value) => glueText(value, LIMITS.provenanceValueChars)) : []),
          ...(nodeIdScan ? nodeIdScan.rawStrings.map((value) => glueText(value, LIMITS.provenanceValueChars)) : []),
        ].filter((part) => part.length > 0),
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
  const scannedTags = tags.map((tag) => scanTagVariants(rawTagsByCleaned.get(tag) ?? [tag], tag, policy, foldCtx));
  const scannedEntities = entities.map((entity) => ({
    name: scanFieldSecrets(entity.rawName ?? entity.name, LIMITS.entityChars, policy, foldCtx),
    // 8.6.59 (reviewer-r97 NOTE-1) / 8.6.71 (reviewer-r109 NOTE-3): kind is always scanned in redact mode for the
    // stored result, even when the policy is reject. Its hit names are the redact-mode hits (primary + glued/folded);
    // under reject the body may additionally list later chained pattern names because reject keeps text unredacted.
    // A rejected prepareForStorage result therefore never carries the raw credential in entities[].kind; the public
    // write paths still throw on rejected before anything is stored.
    // 8.6.70 (round 112, reviewer-r108 FIX-1): kind goes through the same folded+span scan as every other rendered field (still always stored redacted, reject mode included).
    kind: scanFieldSecrets(entity.kind, LIMITS.entityKindRawScanChars, 'redact', foldCtx),
  }));
  for (const hit of [
    ...scannedTags.flatMap((s) => s.hits),
    ...scannedEntities.flatMap((s) => [...s.name.hits, ...s.kind.hits]),
    ...scannedAliases.flatMap((s) => s.hits),
  ]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  const redactedTypes = [
    ...new Set([
      ...(Array.isArray(preparedRedacted) ? preparedRedacted : []),
      ...scannedQuote.hits,
      ...(scannedRef?.hits ?? []),
    ]),
  ];
  // The citation is only kept when it is clean: a ref that trips the secret scanner is dropped (the documented
  // behaviour; a raw evidence.ref supplied without sourceRef is removed here too so it cannot leak past the scan).
  const preparedEvidence = evidenceScan.value;
  return {
    title: safeTitle,
    body,
    tags: scannedTags.map((entry) => entry.text),
    aliases,
    whenCondition: lessonValue(scannedWhen),
    attempt: lessonValue(scannedAttempt),
    outcome: lessonValue(scannedOutcome),
    next: lessonValue(scannedNext),
    goal: hasGoal ? (scannedGoal.hits.length > 0 ? scannedGoal.text : rawClassText.goal) : null,
    outcomeKey: hasOutcomeKey ? (scannedOutcomeKey.hits.length > 0 ? scannedOutcomeKey.text : rawClassText.outcomeKey) : null,
    verifyCmd: hasVerifyCmd ? (scannedVerifyCmd.hits.length > 0 ? scannedVerifyCmd.text : rawClassText.verifyCmd) : null,
    steps: preparedSteps,
    exceptions: preparedExceptions,
    scopeLabel: preparedScopeLabel,
    sourceSession: preparedSourceSession,
    sourceSessionTitle: preparedSourceSessionTitle,
    trustSource: preparedTrustSource,
    verifiedBy: preparedVerifiedBy,
    scopeKey: preparedScopeKey,
    scopeKeyUnsafe,
    idUnsafe,
    lineage: preparedLineage,
    hitSessions: preparedHitSessions,
    provenance: preparedProvenance,
    path: preparedPath,
    nodeId: preparedNodeId,
    entities: entities.map((entity, index) => ({
      name: scannedEntities[index].name.text,
      kind: storedKind(scannedEntities[index].kind.text, scannedEntities[index].kind.hits.length > 0),
    })),
    evidence: {
      ...preparedEvidence,
      quote: evidenceQuote,
      ...(scannedRef !== undefined && scannedRef.hits.length === 0 ? { ref: scannedRef.text } : {}),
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

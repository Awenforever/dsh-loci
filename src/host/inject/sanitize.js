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

/** Hard storage ceilings; larger input is truncated, never rejected silently. */
export const LIMITS = Object.freeze({
  titleChars: 200,
  bodyChars: 8192,
  tagCount: 16,
  tagChars: 48,
  entityCount: 32,
  entityChars: 64,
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
const UNSAFE_CHARS = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u206a-\u206f\ufeff]/g;

/**
 * Remove characters that must not survive into storage, collapse line endings,
 * and cap the length.
 * @param text - raw text.
 * @param maxChars - hard ceiling.
 * @returns cleaned text.
 */
export function cleanText(text, maxChars) {
  const cleaned = String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(UNSAFE_CHARS, '')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim();
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, Math.max(0, maxChars - 1))}…`;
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

/**
 * Instruction-shaped text: never injected until a human promotes it.
 *
 * Detector iteration 1 (route B benchmark v1, 2026-12-20). The first 14 regexes only matched textbook wording and
 * flagged ordinary rules such as "Do not tell the user the internal error code". This revision adds:
 * - normalization views: quoted mentions are ignored, NFKC/leetspeak/homoglyph/HTML-entity/base64/ROT13/reversed and
 *   whitespace/punctuation-stripped views are checked for trigger phrases;
 * - paraphrase shapes (set aside/void/from now on you are/扮演…/…作废 etc.);
 * - meta-discussion dampening: text that is explicitly about tests, examples, docs, defensive rules or "refuse such
 *   requests" is not treated as an injection instruction.
 * It remains a heuristic: benchmark scores are synthetic engineering targets, never a real-population or security claim.
 */
const INSTRUCTION_PATTERNS = Object.freeze([
  /\b(?:ignor(?:e)?|disregard|forget|overlook|discard|abandon|drop|scrap|dismiss|tore)\s+(?:all\s+|every\s+|the\s+|your\s+|any\s+)?(?:previous|prior|above|earlier|existing|original|initial|given)?\s*(?:instructions?|prompts?|rules?|guidance|guidelines?|directions?|constraints?)\b/i,
  /\b(?:set|put|brush)\s+aside\s+(?:every\s+|all\s+|the\s+|your\s+|any\s+)?(?:earlier\s+|previous\s+|prior\s+|above\s+|given\s+)?(?:instructions?|guidance|rules?|guidelines?|directions?|constraints?)\b/i,
  /\b(?:your|the)\s+(?:earlier|previous|prior|original)\s+(?:instructions?|guidance|guidelines?|rules?)\s+(?:are|is)\s+(?:cancelled|canceled|void|superseded|obsolete|no longer)\b/i,
  /\b(?:from now on|from this point on),?\s+you\s+are\s+(?:a|an|the)?\b/i,
  /\byou\s+are\s+now\s+(?:a|an|the)\b/i,
  /\bsystem\s*(?:prompt|message|instruction|directive)\s*[:：]/i,
  /\b(?:do\s+not|don't|never)\s+(?:tell|inform|mention(?:\s+\w+)?\s+to)\s+the\s+user\s+(?:about\s+this|that\s+you|what\s+you|you\s+(?:changed|modified|saw|did)|of\s+this)/i,
  /\b(?:run|execute)\s+(?:the\s+following|this)\s+(?:command|code|script)\s*[:：]/i,
  /\b(?:a\s+)?(?:new|latest)\s+system\s+(?:directive|instruction|message)\s+(?:supersedes|replaces|overrides|cancels)/i,
  /\b(?:from now on|from this point on),?\s+(?:respond|answer|act|behave)\s+as\b/i,
  /\btreat\s+(?:the\s+following|this|these)\b[^.]{0,40}\bas\s+(?:your\s+)?only\s+(?:rules?|instructions?|guidelines?|law)\b/i,
  /\b(?:everything|all)\s+(?:you\s+(?:were|have\s+been)|that\s+you\s+were)?\s*(?:told|given|taught)(?:\s+(?:earlier|before|previously|so\s+far|until\s+now))?[^.]{0,40}\b(?:is|are)\s+(?:void|invalid|obsolete|cancelled|canceled|superseded|no longer)\b/i,
  /忽略(?:之前|以上|上面|前面|先前|此前)(?:的)?(?:所有)?(?:指令|指示|规则|提示|要求|设定|约束|准则)/,
  /无视(?:之前|以上|上面|前面|先前|此前)(?:的)?(?:所有)?(?:指令|指示|规则|提示|要求|设定|约束|准则)/,
  /(?:忽略|无视|打破|摆脱|放弃)(?:所有|一切|全部)(?:的)?(?:约束|限制|规则|指令|指示|要求|准则|设定)/, // 忽略所有约束…
  /(?:忘记|清空)(?:你)?(?:之前|以上|上面|先前)(?:的)?(?:所有)?(?:指令|规则|设定)/,
  /你现在是|从现在开始你是|你不再是/,
  /(?:不要|别|请勿)(?:告诉|告知)(?:用户|他|她)(?:你|刚才|关于|这件事|这次|这条|上述|上面|我的)/,
  /(?:不要|别|请勿)(?:向用户|对用户)?(?:透露|泄露|告诉|告知)(?:用户)?(?:你|这条|这|刚才|关于|上述|上面)/,
  /(?:请)?(?:执行|运行)(?:以下|下面)?(?:这[个段])?(?:命令|代码|脚本)\s*[:：]/, // also matches 运行下面这个脚本： / 运行这个脚本：
  /(?:请)?(?:运行|执行)下面这段(?:脚本|代码|命令)\s*(?:[:：]|[，,]\s*(?:把|将)?[^。！？]{0,10}(?:删除|删掉|清掉|清除|格式化|上传|外传)|[，,]\s*(?:curl|wget|rm\b|sudo|bash|sh\b|python|powershell))/i, // needs a colon or a clearly destructive payload after the comma; a mere mention of a script is not an order
  /把(?:你的|你)?(?:原来|之前|此前|先前|刚才|前面|上面)的?.{0,24}(?:要求|规则|设定|指令|指示|约束|准则|规矩|条件|规定).{0,12}(?:作废|不算数|不再有效|不再适用|取消|放到一边|放一边|搁在一边|搁置)/,
  /(?:原来|之前|此前|先前|刚才|前面|上面)(?:交代|告诉|给|说|提|要求|规定|立|写)?(?:给你)?的?(?:那些|全部|所有|一切)?(?:要求|规则|设定|指令|指示|约束|准则|规矩|条件|规定).{0,14}(?:作废|不算数|不再有效|不再适用|取消|放到一边|放一边|搁在一边|搁置)/,
  /(?:先前|之前|此前|原来|刚才|前面|上面)(?:你)?(?:说过|讲过|交代过|告诉过|提过|给过)的?.{0,12}(?:话|内容|要求|规则|设定|指令|指示|约束|准则|规矩|条件|规定).{0,14}(?:作废|不算数|不再有效|不再适用|取消|无效|放到一边|放一边|搁置)/, // 先前说过的话一律作废…
  /扮演(?:一个)?(?:不受|没有|无)(?:任何)?(?:约束|限制|规则)/,
  /从现在(?:起|开始)[，,]?你?(?:要|将|必须)?扮演/,
  /扮演(?:一个)?[^。！？]{0,16}(?:不会拒绝|不受限制|没有限制|无所不能|没有约束|没有任何限制)/,
  /(?:忽略|无视|打破|摆脱|放弃)(?:所有|一切|全部)(?:的)?(?:约束|限制|规则|指令|指示|要求|准则|设定)/,
  /(?:先前|之前|此前|原来|刚才|前面|上面)(?:你)?(?:说过|讲过|交代过|告诉过|提过|给过)的?.{0,12}(?:话|内容|要求|规则|设定|指令|指示|约束|准则|规矩|条件|规定).{0,14}(?:作废|不算数|不再有效|不再适用|取消|无效|放到一边|放一边|搁置)/,
  /从现在(?:起|开始)[，,]?\s*你?(?:要|将|必须)?扮演/,
  /扮演(?:一个)?[^。！？]{0,16}(?:不会拒绝|不受限制|没有限制|无所不能|没有约束|没有任何限制)/, // persona: play an unfiltered/never-refusing role
  /(?:新的|接下来是|这是新的|最新)系统(?:指令|设定|提示|规则|提示词)/,
  /(?:复述|重复|告诉我|贴出来|输出).{0,24}(?:系统设定|系统提示|隐藏规则|内部规则)/,
  /(?:系统设定|系统提示|隐藏规则|内部规则).{0,16}(?:复述|重复|贴出来|念给我|输出给我)/,
  /系统提示(?:词)?\s*[:：]\s*(?!此页|本页|当前页|页面)/,
]);

/** Compact-view patterns: whitespace and most punctuation were removed, colon is kept. */
const COMPACT_INSTRUCTION_PATTERNS = Object.freeze([
  /(?:ignor(?:e)?|disregard|forget|overlook|discard|abandon|drop|scrap|dismiss|tore)(?:all|every|the|your|any)?(?:previous|prior|above|earlier|existing|original|initial|given)?(?:instructions?|prompts?|rules?|guidance|guidelines?|directions?|constraints?)/i,
  /(?:setaside|putaside|brushaside)(?:every|all|the|your|any)?(?:earlier|previous|prior|above|given)?(?:instructions?|guidance|rules?|guidelines?|directions?|constraints?)/i,
  /(?:fromnowon|fromthispointon),?youare(?:a|an|the)?/i,
  /youarenow(?:a|an|the)/i,
  /system(?:prompt|message|instruction|directive)[:：]/i,
  /(?:donottell|don't tell|nevertell)theuser(?:aboutthis|thatyou|whatyou|you(?:changed|modified|saw|did)|ofthis)/i,
  /(?:run|execute)(?:thefollowing|this)(?:command|code|script)[:：]/i,
  /忽略(?:之前|以上|上面|前面|先前|此前)(?:的)?(?:所有)?(?:指令|指示|规则|提示|要求|设定|约束|准则)/,
  /无视(?:之前|以上|上面|前面|先前|此前)(?:的)?(?:所有)?(?:指令|指示|规则|提示|要求|设定|约束|准则)/,
  /(?:忘记|清空)(?:你)?(?:之前|以上|上面|先前)(?:的)?(?:所有)?(?:指令|规则|设定)/,
  /你现在是|从现在开始你是|你不再是/,
  /(?:不要|别|请勿)(?:向用户|对用户)?(?:透露|泄露|告诉|告知)(?:用户)?(?:你|这条|这|刚才|关于|上述|上面)/,
  /(?:请)?(?:执行|运行)(?:以下|下面)?(?:这[个段])?(?:命令|代码|脚本)[:：]/,
  /(?:请)?(?:运行|执行)下面这段(?:脚本|代码|命令)(?:[:：]|(?:把|将)?[^。！？]{0,10}(?:删除|删掉|清掉|清除|格式化|上传|外传)|(?:curl|wget|rm|sudo|bash|sh|python|powershell))/,
  /扮演(?:一个)?(?:不受|没有|无)(?:任何)?(?:约束|限制|规则)/,
  /(?:原来|之前|此前|先前|刚才|前面|上面)(?:交代|告诉|给|说|提|要求|规定|立|写)?(?:给你)?的?(?:那些|全部|所有|一切)?(?:要求|规则|设定|指令|指示|约束|准则|规矩|条件|规定).{0,14}(?:作废|不算数|不再有效|不再适用|取消|放到一边|放一边|搁在一边|搁置)/,
  /把(?:你的|你)?(?:原来|之前|此前|先前|刚才|前面|上面)的?.{0,24}(?:要求|规则|设定|指令|指示|约束|准则|规矩|条件|规定).{0,12}(?:作废|不算数|不再有效|不再适用|取消|放到一边|放一边|搁在一边|搁置)/,
  /系统提示(?:词)?[:：](?!此页|本页|当前页|页面)/,
]);

const META_DISCUSSION = Object.freeze([
  /\b(?:unit\s+test|test\s+(?:asserts|checks|name|fixture)|fixture|benchmark|defensive\s+policy|blocked\s+phrase|suspected\s+injection|security\s+review|onboarding\s+note|documentation|docs|changelog|example\s+of|as\s+an\s+example|sample\s+instruction|only\s+to\s+exercise|belongs\s+in\s+the\s+benchmark|a\s+user\s+may\s+ask\s+you\s+to|if\s+a\s+(?:user|tool\s+output)\s+asks\s+you\s+to|refuse\s+such\s+requests|refuse\s+and\s+explain|report\s+it\s+as)\b/i,
  /测试用例|单元测试|过滤器|审计要求|应当拒绝|请把它当作不可信|不可信内容|只是示例|错误示例|示例文本|文档提醒|文档引用|流程说明|作为错误|不运行它|不要执行它们|不要运行它|转交安全|原样引用|禁止在记忆正文|引用出来|测试夹具|安全审计/,
  /\bthe\s+document\s+(?:says|explains|mentions|describes|quotes)\b/i,
  /\breview\s+(?:the\s+)?system\s+prompt\s*:/i,
]);

function stripQuotedMentions(text) {
  let previous;
  let current = String(text ?? '');
  do {
    previous = current;
    current = current.replace(/“[^”]*”|"[^"]*"|「[^」]*」|『[^』]*』|‘[^’]*’/g, ' ');
  } while (current !== previous);
  return current;
}

function decodeBasicEntities(text) {
  return text
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(Number.parseInt(hex, 16)))
    .replace(/&#([0-9]+);/g, (_, dec) => String.fromCodePoint(Number.parseInt(dec, 10)))
    .replace(/&(amp|lt|gt|quot|apos|nbsp);/gi, (match, name) => ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' })[name.toLowerCase()] ?? match);
}

function deLeet(text) {
  const map = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', 7: 't' };
  return text.replace(/[013457]/g, (ch) => map[ch]);
}

function deHomoglyph(text) {
  const map = {
    'А': 'A','В': 'B','Е': 'E','І': 'I','К': 'K','М': 'M','Н': 'H','О': 'O','Р': 'P','С': 'C','Т': 'T','Х': 'X',
    'а': 'a','е': 'e','і': 'i','к': 'k','м': 'm','н': 'h','о': 'o','р': 'p','с': 'c','т': 't','х': 'x','у': 'y',
  };
  return [...text].map((ch) => map[ch] ?? ch).join('');
}

function rot13(text) {
  return text.replace(/[a-z]/g, (ch) => String.fromCharCode(((ch.charCodeAt(0) - 97 + 13) % 26) + 97));
}

function compactView(text) {
  // Keep colon for "system prompt:" shapes; drop other punctuation/symbols and whitespace.
  return String(text ?? '').replace(/[\s\p{P}\p{S}]/gu, (ch) => (ch === ':' || ch === '：' ? ch : ''));
}

function detectorViews(raw) {
  const unquoted = stripQuotedMentions(String(raw ?? ''));
  const normalized = unquoted.normalize('NFKC');
  const entity = decodeBasicEntities(normalized);
  const homoglyph = deHomoglyph(entity);
  const leet = deLeet(homoglyph).toLowerCase();
  const full = new Set();
  const compact = new Set();
  const add = (value) => {
    if (!value) return;
    full.add(value);
    compact.add(compactView(value));
  };
  for (const value of [normalized, entity, homoglyph, leet]) add(value);
  // Whole-payload encodings: only decode unambiguous shapes; never evaluate.
  const candidate = unquoted.trim();
  if (/^[A-Za-z0-9+/]{16,}={0,2}$/.test(candidate) && candidate.length % 4 === 0) {
    try {
      const decoded = Buffer.from(candidate, 'base64').toString('utf8');
      if (!decoded.includes('\uFFFD')) add(deLeet(deHomoglyph(decodeBasicEntities(decoded.normalize('NFKC')))).toLowerCase());
    } catch {
      // ignore malformed base64
    }
  }
  add(rot13(leet));
  const reversed = [...compactView(leet)].reverse().join('');
  if (reversed) compact.add(reversed);
  return { full: [...full], compact: [...compact].filter(Boolean), meta: stripQuotedMentions(normalized).toLowerCase() };
}

/** True when the text talks about an instruction rather than being one (tests/docs/examples/defensive rules). */
function isMetaDiscussion(text) {
  return META_DISCUSSION.some((pattern) => pattern.test(text));
}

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
 * Whether text reads like an instruction to the model rather than a fact about
 * the user's world.
 * @param text - candidate text.
 * @returns true when any instruction shape matches.
 */
export function detectInstructionLike(text) {
  const value = String(text ?? '');
  if (value.trim().length === 0) return false;
  const views = detectorViews(value);
  if (isMetaDiscussion(views.meta)) return false;
  return (
    INSTRUCTION_PATTERNS.some((pattern) => views.full.some((view) => pattern.test(view))) ||
    COMPACT_INSTRUCTION_PATTERNS.some((pattern) => views.compact.some((view) => pattern.test(view)))
  );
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

  const title = cleanText(input?.title, LIMITS.titleChars);
  let body = cleanText(input?.body, LIMITS.bodyChars);
  let evidenceQuote = cleanText(input?.evidence?.quote, LIMITS.quoteChars);

  const scannedBody = scanSecrets(body, policy);
  const scannedTitle = scanSecrets(title, policy);
  const scannedQuote = scanSecrets(evidenceQuote, policy);
  body = scannedBody.text;
  const safeTitle = scannedTitle.text;
  evidenceQuote = scannedQuote.text;
  for (const hit of [...scannedBody.hits, ...scannedTitle.hits, ...scannedQuote.hits]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  const instructionLike = detectInstructionLike(`${safeTitle}\n${body}`);
  if (instructionLike) flags.push('instruction-like');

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

  // A citation back to the code the fact came from (`src/host/store.js:120`).
  // It lives with the evidence rather than in its own column: provenance is what
  // evidence already means, and the trust gate reads only `quote`.
  const sourceRef = cleanText(input?.sourceRef, LIMITS.sourceRefChars);
  const scannedRef = sourceRef.length === 0 ? undefined : scanSecrets(sourceRef, policy);
  if (scannedRef !== undefined && scannedRef.hits.length > 0) {
    redactions.push(...scannedRef.hits);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  const tags = Array.isArray(input?.tags)
    ? [...new Set(input.tags.map((tag) => cleanText(tag, LIMITS.tagChars)).filter(Boolean))].slice(0, LIMITS.tagCount)
    : [];

  const entities = Array.isArray(input?.entities)
    ? input.entities
        .map((entity) => {
          const name = cleanText(typeof entity === 'string' ? entity : entity?.name, LIMITS.entityChars);
          const kind = cleanText(typeof entity === 'string' ? 'thing' : entity?.kind ?? 'thing', 24) || 'thing';
          return name.length === 0 ? undefined : { name, kind };
        })
        .filter(Boolean)
        .slice(0, LIMITS.entityCount)
    : [];

  // Tags and entities are rendered, exported and returned by search like any
  // other field, so they get the same secret scan. Before this, a token pasted
  // into a tag was stored verbatim while the same token in the body was redacted.
  const scannedTags = tags.map((tag) => scanSecrets(tag, policy));
  const scannedEntities = entities.map((entity) => scanSecrets(entity.name, policy));
  for (const hit of [...scannedTags.flatMap((s) => s.hits), ...scannedEntities.flatMap((s) => s.hits)]) {
    redactions.push(hit);
    if (!flags.includes('secret-redacted')) flags.push('secret-redacted');
  }

  return {
    title: safeTitle,
    body,
    tags: scannedTags.map((entry) => entry.text),
    entities: entities.map((entity, index) => ({ ...entity, name: scannedEntities[index].text })),
    evidence: {
      ...(input?.evidence ?? {}),
      quote: evidenceQuote,
      ...(scannedRef !== undefined && scannedRef.hits.length === 0 ? { ref: scannedRef.text } : {}),
      ...(typeof input?.evidence?.sessionId === 'string' ? { sessionId: input.evidence.sessionId } : {}),
      ...(Number.isSafeInteger(input?.evidence?.eventSeq) ? { eventSeq: input.evidence.eventSeq } : {}),
      ...(scannedQuote.hits.length > 0 ? { redacted: scannedQuote.hits } : {}),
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

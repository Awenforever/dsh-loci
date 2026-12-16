/**
 * The governance-file protocol block.
 *
 * A memory system with no reminder is a memory system nobody writes to: recording happens only when the working model
 * chooses to call `loci_record`, so the protocol exists to make it remember at the right moments. That also makes it
 * expensive — `AGENTS.md` loads on every turn — so the block is capped and contains triggers, never content.
 *
 * ## Whole-block replacement, on purpose
 *
 * The block is delimited by two markers and is always replaced or removed **as a unit**. A precise in-place edit would
 * have to understand the block's internals, which means a future version could half-update an older block and leave a
 * rule that no version ever intended. Replacing between the markers means the result depends only on the new block,
 * not on what was there before — so install, upgrade and uninstall are all the same operation with different text.
 *
 * ## Failure is loud
 *
 * If one marker is present without the other, the file is left untouched and the reason is returned. Guessing at a
 * half-written block is how a governance file ends up with a stray HTML comment and no protocol, or worse, with a
 * duplicated one that says two different things on alternate lines.
 *
 * @module dsh-loci/host/protocol
 */

import { constants as fsConstants, copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

/** Bump when the block's text changes; an installed block with a different version is replaced, not merged. */
export const PROTOCOL_VERSION = 2;

export const PROTOCOL_BEGIN = '<!-- dsh-loci:protocol:begin (managed; edits inside are overwritten) -->';
export const PROTOCOL_END = '<!-- dsh-loci:protocol:end -->';

/**
 * The block itself.
 *
 * ## The budget is checkpoints, not lines
 *
 * What a block costs each turn is not its line count but how many *judgeable checks* the model has to run. This one
 * has four trigger checks plus one closing review — about as many as a model will actually execute. The failure mode
 * of every such block is a line nobody can evaluate ("remember what matters"), which costs a slot and returns nothing:
 * thirty judgeable lines beat twenty that mix in three unjudgeable ones.
 *
 * ## Trigger and fields are the same shape
 *
 * Each row's observation is also its schema: `[failure, then fixed]` maps onto attempt → outcome → next, so the moment
 * the fields can be filled is exactly the moment to record. That is why this block never states a quality bar — the
 * tool's own refusals are the bar.
 *
 * ## It does not restate the governance file
 *
 * `AGENTS.md` §7 already says what is worth writing down (still true next time, traceable, actually triggered; no
 * progress narration, no temporary state). Repeating that here would pay the standing cost twice and was the main
 * reason this block was previously longer than it needed to be.
 *
 * Language is chosen per phrase: field names stay English because that is what the tool arguments are called, and a
 * rule reads best in whichever language makes it shortest.
 */
export const PROTOCOL_BODY = [
  '## 记忆协议（dsh-loci）',
  '',
  '命中才动手；没命中就不调用，不"顺便记一条"。一次命中多条，分别记。',
  '**证据是门槛**：没有观测就记不下；带上观测，三类记完当场可用，不需要等人批准。只有升格进 AGENTS.md 才需要人点头。',
  '',
  '- **[失败/被纠正]** 报错、退出码非 0、输出不符预期，或用户说"不对"、否掉你的方案——**且你已改正**',
  '  → `loci_record class=episode`：situation / attempt / outcome / next / evidence（贴报错或那条调用）',
  '- **[被约束]** 用户用契约措辞下指令：「记住」「确保」「绝对不能」「禁止」「以后都」「下次一定」「统一成」',
  '  → `loci_record class=boundary`：constraint 写成 must / must-not 句，evidence = 原话。**必须记成约束，不记成"用户说过…"**',
  '- **[可重跑]** 实测 ≥2 次才成，且你能写出验证命令',
  '  → `loci_record class=procedure`：goal / steps / outcomeKey / verifyCmd。写不出 verifyCmd 就不记',
  '- **[该查]** 用户提过去（上次 / 以前 / 为什么当初 / 继续）；即将做不可逆动作（删 / 覆盖 / 移动 / 改配置）；重试一个失败过的做法',
  '  → `loci_recall`，用 scope 或 class 收窄。**无 query 时长期为空 = 你从没在记**',
  '- **[该复查]** 用到一条记忆之后要落账：**还成立就 `loci_revise action=keep`**（只重置 drift，不改内容）',
  '  → 内容变了用 `modify` 并加 `change=claim`；发现它已经不成立，同样是 `modify`，不要另记一条',
  '',
  '每次 record 都带 title + body。内容你写，工具只校验；**被拒一次 = 判据不够**，补不齐就换 class 或放弃，不换措辞重试。',
  '',
  '**只读不落账，drift 只涨不降**——"该看看了"会烂成噪音墙。',
  '**两种时间，别混用**：`drift` 是内部标尺（μ，按工作量算），`saved` 是外部钟点（真实日期）。用 `saved` 去理解用户说的"刚刚/昨天"；用 `drift` 判断这条记忆是否还新鲜。**μ 不能回答日历问题，日期也不能用来判断新旧。**',
  '工具返回里的 `reconcile` 会列出可用的动作；**主张本身变了（尤其变反）时必须加 `change=claim`**，否则旧别名与证据仍指向反面。',
  '',
  '**说"完成"之前回看本轮**：有没有失败、纠正、或被声明的约束还没落账？有 → 先记再答。同类问题第二次出现 → `loci_revise merge` 进第一条，不新开。',
  '',
  '长期不变的约束用 `loci_graduate`（id + text + why）提案，人批准；插件不会自己改 AGENTS.md。',
].join('\n');

/** The full block, markers included. */
export function renderProtocolBlock() {
  return `${PROTOCOL_BEGIN}\n${PROTOCOL_BODY}\n${PROTOCOL_END}`;
}

/**
 * Where the managed region sits in a file, if it is there at all.
 * @param text - file contents.
 * @returns `{state, start, end}` where state is `absent`, `present` or `broken`.
 */
export function findProtocolRegion(text) {
  const begin = text.indexOf(PROTOCOL_BEGIN);
  const end = text.indexOf(PROTOCOL_END);
  if (begin < 0 && end < 0) return { state: 'absent', start: -1, end: -1 };
  // One marker without the other is a half-written file. Report it rather than repairing by guesswork.
  if (begin < 0 || end < 0 || end < begin) return { state: 'broken', start: begin, end };
  return { state: 'present', start: begin, end: end + PROTOCOL_END.length };
}

/** The block currently installed, without its markers. Null when there is none. */
export function installedProtocolBody(text) {
  const region = findProtocolRegion(text);
  if (region.state !== 'present') return null;
  const inner = text.slice(region.start + PROTOCOL_BEGIN.length, region.end - PROTOCOL_END.length);
  return inner.replace(/^\n/, '').replace(/\n$/, '');
}

/**
 * The file's dominant line ending, so an injected block does not turn a CRLF file into a mixed one.
 * @param text - file contents.
 */
const lineEndingOf = (text) => (text.includes('\r\n') ? '\r\n' : '\n');

/**
 * Write a governance file, refusing rather than damaging.
 *
 * Three protections, each for a specific way the naive version failed in review:
 *
 * 1. **Encoding check.** `readFileSync(file, 'utf8')` on a GBK file does not throw — it produces U+FFFD replacement
 *    characters, and writing that back destroys every non-ASCII character in the user's file permanently. Measured:
 *    5 bytes of Chinese became 2012 bytes of replacement characters, with only `installed` in the log.
 * 2. **Backup first.** This file is not ours. A copy next to it costs a few KB and is the difference between "undo"
 *    and "reconstruct".
 * 3. **Write then rename.** A partial write leaves a governance file with half a protocol block; rename is atomic on
 *    both NTFS and POSIX.
 *
 * @param file - path to the file.
 * @param next - the complete new contents.
 * @param original - the bytes as they were, for the encoding check and the backup.
 */
function writeGovernanceFile(file, next, original) {
  // Refuse to touch a file we cannot round-trip. Silent corruption of a governance file is worse than a failed
  // install, because the failure is visible and the corruption is not.
  const decoded = Buffer.from(original).toString('utf8');
  if (Buffer.from(decoded, 'utf8').compare(Buffer.from(original)) !== 0) {
    throw new Error(
      `${file} is not valid UTF-8; refusing to rewrite it, because doing so would replace every non-ASCII character with a placeholder`,
    );
  }

  // Two writes can land in the same millisecond (a fast POSIX filesystem, unlike the slower NTFS where this was first
  // tested). `copyFileSync` truncates an existing destination, so a timestamp-only name silently lost the first
  // backup. COPYFILE_EXCL makes the create atomic, and a suffix keeps every backup of that millisecond.
  const base = `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`;
  let backup = base;
  for (let suffix = 1; ; suffix += 1) {
    try {
      copyFileSync(file, backup, fsConstants.COPYFILE_EXCL);
      break;
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error;
      backup = `${base}-${suffix}`;
    }
  }

  const temporary = `${file}.tmp-${process.pid}`;
  writeFileSync(temporary, next, 'utf8');
  renameSync(temporary, file);
}

/**
 * Put the protocol block into a governance file, or take it out.
 *
 * Also exported as separate operations below; this one exists because callers usually hold a path and want a single
 * answer about what happened.
 *
 * @param file - path to `AGENTS.md`.
 * @param options - `apply` (true to install, false to remove), `dryRun`.
 * @returns `{action, changed, reason}` — `action` is one of `installed`, `replaced`, `unchanged`, `removed`, `absent`,
 *   `broken`, `created`.
 */
export function syncProtocol(file, options = {}) {
  const apply = options.apply !== false;
  const exists = existsSync(file);
  if (!exists && !apply) return { action: 'absent', changed: false, reason: 'file does not exist' };

  const originalBytes = exists ? readFileSync(file) : Buffer.alloc(0);
  const original = originalBytes.toString('utf8');
  const eol = lineEndingOf(original);
  const region = findProtocolRegion(original);

  if (region.state === 'broken') {
    return {
      action: 'broken',
      changed: false,
      reason: 'one marker is present without the other; left the file untouched rather than guessing at a half-written block',
    };
  }

  // Remove.
  if (!apply) {
    if (region.state === 'absent') return { action: 'absent', changed: false, reason: 'no protocol block to remove' };
    const next = removeRegion(original, region, eol);
    if (options.dryRun === true) return { action: 'removed', changed: true, reason: 'dry run' };
    writeGovernanceFile(file, next, originalBytes);
    return { action: 'removed', changed: true, reason: 'protocol block removed' };
  }

  // Install or replace — the same whole-block write either way.
  const block = renderProtocolBlock().split('\n').join(eol);
  if (region.state === 'present') {
    const current = installedProtocolBody(original);
    if (current === PROTOCOL_BODY) return { action: 'unchanged', changed: false, reason: 'already current' };
    const next = original.slice(0, region.start) + block + original.slice(region.end);
    if (options.dryRun === true) return { action: 'replaced', changed: true, reason: 'dry run' };
    writeGovernanceFile(file, next, originalBytes);
    return { action: 'replaced', changed: true, reason: 'existing block replaced as a whole' };
  }

  const next = appendBlock(original, block, eol);
  if (options.dryRun === true) return { action: exists ? 'installed' : 'created', changed: true, reason: 'dry run' };
  if (!exists) {
    // A file we are creating is ours to write directly: there is nothing to preserve or back up.
    writeFileSync(file, next, 'utf8');
    return { action: 'created', changed: true, reason: 'file created with the protocol block' };
  }
  writeGovernanceFile(file, next, originalBytes);
  return { action: 'installed', changed: true, reason: 'protocol block appended' };
}

/**
 * Drop the managed region, leaving everything else as it was.
 *
 * Install adds exactly one blank line before the block and one newline after it, so removal collapses the trailing
 * newlines of the prefix back to a single line ending and strips the newlines the block introduced after itself. That
 * makes install-then-remove a byte-exact round trip for the ordinary case of a file ending with one newline — the
 * property that makes writing to a governance file acceptable at all.
 */
function removeRegion(text, region, eol) {
  const before = text.slice(0, region.start).replace(/(?:\r?\n)+$/, '');
  const after = text.slice(region.end).replace(/^(?:\r?\n)+/, '');
  if (before === '') return after;
  // The prefix keeps the single line ending the original file had, not the two the install added.
  return `${before}${eol}${after === '' ? '' : `${after}`}`;
}

/** Append the block at the end, separated by exactly one blank line. */
function appendBlock(text, block, eol) {
  if (text.length === 0) return `${block}${eol}`;
  const trimmed = text.replace(/(\r?\n)+$/, '');
  return `${trimmed}${eol}${eol}${block}${eol}`;
}

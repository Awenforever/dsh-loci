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

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

/** Bump when the block's text changes; an installed block with a different version is replaced, not merged. */
export const PROTOCOL_VERSION = 1;

export const PROTOCOL_BEGIN = '<!-- dsh-loci:protocol:begin (managed; edits inside are overwritten) -->';
export const PROTOCOL_END = '<!-- dsh-loci:protocol:end -->';

/**
 * The block itself.
 *
 * Kept short because it is paid for on every turn. Each row answers one question: *am I at this moment right now?*
 * A trigger a model cannot check against its present situation is decoration.
 *
 * Language is chosen per phrase, not per file: field names stay English because that is what the tool arguments are
 * called, and a rule reads better in whichever language makes it shortest. Purity costs precision.
 */
export const PROTOCOL_BODY = [
  '## 记忆协议（dsh-loci）',
  '',
  '以下时刻主动调用工具。插件不会自动记录——不调用就没有记忆。',
  '',
  '| 此刻 | 动作 |',
  '|---|---|',
  '| 用户明说「记住 / 确保 / 绝对不能 / 禁止 / 以后都 / 统一成」这类**约定式**表达 | `loci_record`，归 boundary（规则）或 procedure（做法），evidence 填这句话本身 |',
  '| 工具连续失败后终于成功 | `loci_record` class=episode，situation/attempt/outcome/next 四件套，evidence 填那条终于成功的调用 |',
  '| 用户纠正你（「不对 / 我说的是」） | `loci_record` class=episode：错在哪、正确是什么，evidence 填纠正你的那句 |',
  '| 要做一件不熟的事，或记得在这块踩过坑 | `loci_recall "<要做什么>"`，先查再动手 |',
  '| 看到 drift 大或 band=stale 的条目 | `loci_recall --detail full` 复核，再决定 `loci_revise` 还是 `keep` |',
  '| 记忆与当前观测冲突 | `loci_revise --action contest --evidence <观测>`：观测优先，不要照记忆硬做 |',
  '| 同一教训已在多个 session 出现 | `loci_graduate` 提案升格；人批准，插件不改 AGENTS.md |',
  '',
  '- evidence 是**工具输出或用户原话**，不是猜测；记不下 evidence 就别记。',
  '- 一次成功不算经验，**失败后修好的那次**才是。',
  '- `keep` 是答案不是敷衍：看过且仍成立就说 keep，它把 drift 归零。',
  '- 宁可不记，不要记猜。',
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

  const original = exists ? readFileSync(file, 'utf8') : '';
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
    writeFileSync(file, next, 'utf8');
    return { action: 'removed', changed: true, reason: 'protocol block removed' };
  }

  // Install or replace — the same whole-block write either way.
  const block = renderProtocolBlock().split('\n').join(eol);
  if (region.state === 'present') {
    const current = installedProtocolBody(original);
    if (current === PROTOCOL_BODY) return { action: 'unchanged', changed: false, reason: 'already current' };
    const next = original.slice(0, region.start) + block + original.slice(region.end);
    if (options.dryRun === true) return { action: 'replaced', changed: true, reason: 'dry run' };
    writeFileSync(file, next, 'utf8');
    return { action: 'replaced', changed: true, reason: 'existing block replaced as a whole' };
  }

  const next = appendBlock(original, block, eol);
  if (options.dryRun === true) return { action: exists ? 'installed' : 'created', changed: true, reason: 'dry run' };
  writeFileSync(file, next, 'utf8');
  return {
    action: exists ? 'installed' : 'created',
    changed: true,
    reason: exists ? 'protocol block appended' : 'file created with the protocol block',
  };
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

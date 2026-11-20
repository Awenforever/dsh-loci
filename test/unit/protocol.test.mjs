import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  PROTOCOL_BEGIN,
  PROTOCOL_BODY,
  PROTOCOL_END,
  findProtocolRegion,
  installedProtocolBody,
  syncProtocol,
} from '../../src/host/protocol.js';

/**
 * The protocol block is written into `~/.dsh/AGENTS.md` — a governance file, not ours.
 *
 * So the properties under test are about restraint: install is byte-for-byte reversible, upgrade replaces the whole
 * block rather than editing inside it, a half-written file is never guessed at, and a file with no block is left
 * exactly as it was when we are asked to remove one that is not there.
 */

/** Every scratch directory this file makes, removed by the `after` hook below. */
const scratchDirs = [];

function cleanupScratch() {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  scratchDirs.length = 0;
}

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'loci-protocol-'));
  scratchDirs.push(dir);
  return dir;
};

after(cleanupScratch);


const fileWith = (text) => {
  const dir = scratch();
  const file = join(dir, 'AGENTS.md');
  writeFileSync(file, text, 'utf8');
  return file;
};

const ORIGINAL = '# 全局约定\n\n第一条：不要覆盖 node_modules。\n\n第二条：证据要能回源。\n';

test('install appends the block and keeps the original bytes', () => {
  const file = fileWith(ORIGINAL);
  const result = syncProtocol(file, { apply: true });

  assert.equal(result.action, 'installed');
  const after = readFileSync(file, 'utf8');
  assert.ok(after.startsWith(ORIGINAL.trimEnd()), 'the original content must be untouched at the start');
  assert.ok(after.includes(PROTOCOL_BEGIN));
  assert.ok(after.includes(PROTOCOL_END));
});

test('install twice changes nothing the second time', () => {
  const file = fileWith(ORIGINAL);
  syncProtocol(file, { apply: true });
  const once = readFileSync(file, 'utf8');

  const second = syncProtocol(file, { apply: true });
  assert.equal(second.action, 'unchanged');
  assert.equal(readFileSync(file, 'utf8'), once, 'a second install must be a no-op, not a duplicate block');
});

test('removing the block restores the file byte-for-byte', () => {
  const file = fileWith(ORIGINAL);
  syncProtocol(file, { apply: true });
  syncProtocol(file, { apply: false });

  // This is the promise that makes writing to a governance file acceptable at all.
  assert.equal(readFileSync(file, 'utf8'), ORIGINAL);
});

test('removing a block that is not there does not touch the file', () => {
  const file = fileWith(ORIGINAL);
  const result = syncProtocol(file, { apply: false });

  assert.equal(result.action, 'absent');
  assert.equal(readFileSync(file, 'utf8'), ORIGINAL);
});

test('one marker without the other is reported, not repaired', () => {
  const half = `${ORIGINAL}\n${PROTOCOL_BEGIN}\n半写的一段\n`;
  const file = fileWith(half);
  const result = syncProtocol(file, { apply: true });

  assert.equal(result.action, 'broken');
  assert.ok(result.reason.includes('without the other'));
  // Guessing here could duplicate the protocol or leave a stray HTML comment in a file that loads every turn.
  assert.equal(readFileSync(file, 'utf8'), half, 'a broken region must be left exactly as found');
});

test('an upgrade replaces the whole block instead of editing inside it', () => {
  const file = fileWith(ORIGINAL);
  syncProtocol(file, { apply: true });

  // Simulate an older version's block still sitting in the file.
  const stale = readFileSync(file, 'utf8').replace(PROTOCOL_BODY, '## 记忆协议（旧版）\n\n旧的规则。');
  writeFileSync(file, stale, 'utf8');
  assert.ok(readFileSync(file, 'utf8').includes('旧的规则'));

  const result = syncProtocol(file, { apply: true });
  assert.equal(result.action, 'replaced');
  const after = readFileSync(file, 'utf8');
  assert.ok(!after.includes('旧的规则'), 'stale text must be gone, not merged with the new block');
  assert.ok(after.includes(PROTOCOL_BODY), 'the new block must be present in full');
  assert.ok(after.startsWith(ORIGINAL.trimEnd()), 'the rest of the file must be untouched');
});

test('replacement is idempotent across repeated runs', () => {
  const file = fileWith(ORIGINAL);
  syncProtocol(file, { apply: true });
  syncProtocol(file, { apply: true });
  syncProtocol(file, { apply: true });
  const text = readFileSync(file, 'utf8');
  assert.equal(findProtocolRegion(text).state, 'present');
  assert.equal(text.split(PROTOCOL_BEGIN).length - 1, 1, 'exactly one block, however many installs ran');
});

test('a missing file is created containing only the block', () => {
  const dir = scratch();
  const file = join(dir, 'AGENTS.md');
  const result = syncProtocol(file, { apply: true });

  assert.equal(result.action, 'created');
  const text = readFileSync(file, 'utf8');
  assert.ok(text.startsWith(PROTOCOL_BEGIN));
});

test('a CRLF file stays CRLF', () => {
  const crlf = '# 约定\r\n\r\n第一条：证据要能回源。\r\n';
  const file = fileWith(crlf);
  syncProtocol(file, { apply: true });

  const after = readFileSync(file, 'utf8');
  // A block that used \n in a \r\n file would leave the file with mixed endings, which shows up as a whole-file diff
  // the next time anyone opens it in an editor.
  const withoutBlock = after.replace(`${PROTOCOL_BEGIN}\r\n`, '').replace(`\r\n${PROTOCOL_END}`, '');
  assert.ok(!/(?<!\r)\n/.test(withoutBlock.split(PROTOCOL_BODY.replace(/\n/g, '\r\n'))[0] ?? ''));
  assert.ok(after.includes(`${PROTOCOL_BEGIN}\r\n`), 'the block should use the file line ending');
});

test('dry run reports what it would do and writes nothing', () => {
  const file = fileWith(ORIGINAL);
  const result = syncProtocol(file, { apply: true, dryRun: true });

  assert.equal(result.action, 'installed');
  assert.equal(result.changed, true);
  assert.equal(readFileSync(file, 'utf8'), ORIGINAL, 'a dry run must not write');
});

test('the installed body is what the module would render', () => {
  const file = fileWith(ORIGINAL);
  syncProtocol(file, { apply: true });
  assert.equal(installedProtocolBody(readFileSync(file, 'utf8')), PROTOCOL_BODY);
});

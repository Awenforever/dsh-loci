import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { PROTOCOL_BEGIN, PROTOCOL_END, syncProtocol } from '../../src/host/protocol.js';

/**
 * The three ways the naive governance-file write damaged or could damage a file the plugin does not own.
 *
 * Each was found by an independent audit against a copy of the real file, and each is silent: the failure shows up as
 * "installed" in the log while the file has been changed in a way the person did not ask for.
 */

/** Every scratch directory this file makes, removed by the `after` hook below. */
const scratchDirs = [];

function cleanupScratch() {
  for (const dir of scratchDirs) rmSync(dir, { recursive: true, force: true });
  scratchDirs.length = 0;
}

const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), 'loci-governance-'));
  scratchDirs.push(dir);
  return dir;
};

after(cleanupScratch);

const fileWith = (bytes) => {
  const file = join(scratch(), 'AGENTS.md');
  writeFileSync(file, bytes);
  return file;
};

test('a non-UTF-8 file is refused instead of being replaced with placeholders', () => {
  // GBK bytes for "中文\n". Decoded as UTF-8 this becomes replacement characters, and writing them back destroys every
  // non-ASCII character in the user's file permanently — measured at 5 bytes becoming 2012 with only `installed` logged.
  const gbk = Buffer.from([0xd6, 0xd0, 0xce, 0xc4, 0x0a]);
  const file = fileWith(gbk);

  assert.throws(() => syncProtocol(file, { apply: true }), /not valid UTF-8/);
  const after = readFileSync(file);
  assert.ok(after.equals(gbk), 'the file must be byte-identical after a refusal');
});

test('a backup is written before the file is modified', () => {
  const original = '# 约定\n\n第一条：证据要能回源。\n';
  const file = fileWith(Buffer.from(original, 'utf8'));

  syncProtocol(file, { apply: true });

  const backups = readdirSync(scratchOf(file)).filter((name) => name.startsWith('AGENTS.md.bak-'));
  assert.ok(backups.length >= 1, 'a governance file must be recoverable without reconstructing it');
});

/** The directory holding a file, without importing path helpers just for this. */
const scratchOf = (file) => file.slice(0, file.lastIndexOf('\\') >= 0 ? file.lastIndexOf('\\') : file.lastIndexOf('/'));

test('a partial write cannot be observed, because the write is a rename', () => {
  const original = '# 约定\n\n第一条：证据要能回源。\n';
  const file = fileWith(Buffer.from(original, 'utf8'));

  syncProtocol(file, { apply: true });

  // No temporary file is left behind: the rename either happened or it did not.
  const leftovers = readdirSync(scratchOf(file)).filter((name) => name.includes('.tmp-'));
  assert.deepEqual(leftovers, [], 'an interrupted write must not leave a half-written governance file');
  assert.ok(readFileSync(file, 'utf8').includes(PROTOCOL_BEGIN));
  assert.ok(readFileSync(file, 'utf8').includes(PROTOCOL_END));
});

test('removing the block is also backed up and atomic', () => {
  const original = '# 约定\n\n第一条：证据要能回源。\n';
  const file = fileWith(Buffer.from(original, 'utf8'));
  syncProtocol(file, { apply: true });
  const withBlock = readFileSync(file, 'utf8');

  syncProtocol(file, { apply: false });

  assert.equal(readFileSync(file, 'utf8'), original, 'removal must still restore the original bytes');
  const backups = readdirSync(scratchOf(file)).filter((name) => name.startsWith('AGENTS.md.bak-'));
  // Two writes, two backups — the install and the removal are equally undoable. On a fast filesystem both writes can
  // share one millisecond; the names must still differ and neither copy may overwrite the other (CI Linux caught this).
  assert.ok(backups.length >= 2, `expected a backup per write, saw ${backups.length}`);
  const backupContents = backups.map((name) => readFileSync(join(scratchOf(file), name), 'utf8'));
  assert.ok(backupContents.some((text) => text === original), 'one backup holds the bytes from before the install');
  assert.ok(backupContents.some((text) => text.includes(PROTOCOL_END)), 'one backup holds the bytes from before the removal');
  assert.ok(withBlock.includes(PROTOCOL_END));
});

test('a valid UTF-8 file is written normally', () => {
  const original = '# 约定\n\n第一条：证据要能回源。\n第二条：不要覆盖 node_modules。\n';
  const file = fileWith(Buffer.from(original, 'utf8'));

  const result = syncProtocol(file, { apply: true });
  assert.equal(result.action, 'installed');
  assert.ok(readFileSync(file, 'utf8').startsWith(original.trimEnd()), 'the original content must be preserved');
});

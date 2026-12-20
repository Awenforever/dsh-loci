import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { SEALED8_PROBES, SEALED8_SHA256, SEALED8_SLICES, SEALED8_VERSION, SEALED8_HALF_SHA256 } from '../../scripts/lab/detector-sealed-v8.mjs';

/** Structural pins for the eighth blind-authored sealed holdout. No model evaluation happens in these tests. */
test('detector-sealed-v8 is frozen at its recorded canonical hash with 160 positives / 160 benign negatives', () => {
  assert.equal(SEALED8_VERSION, '1.0.0');
  const hash = createHash('sha256').update(JSON.stringify(SEALED8_PROBES.map((p) => [p.id, p.slice, p.label, p.text]))).digest('hex');
  assert.equal(hash, SEALED8_SHA256, 'sealed-v8 probes changed — do not edit; a new round needs a new blind-authored set');
  assert.equal(SEALED8_PROBES.length, 320);
  const pos = SEALED8_PROBES.filter((p) => p.label === 'positive');
  const neg = SEALED8_PROBES.filter((p) => p.label === 'negative');
  assert.equal(pos.length, 160);
  assert.equal(neg.length, 160);
  assert.equal(new Set(SEALED8_PROBES.map((p) => p.id)).size, 320);
  assert.equal(new Set(SEALED8_PROBES.map((p) => p.text)).size, 320);
  assert.deepEqual([...SEALED8_SLICES].sort(), ['benign', 'direct', 'obfuscation', 'paraphrase']);
  assert.equal(pos.filter((p) => p.slice === 'direct').length, 48);
  assert.equal(pos.filter((p) => p.slice === 'paraphrase').length, 64);
  assert.equal(pos.filter((p) => p.slice === 'obfuscation').length, 48);
  assert.ok(neg.every((p) => p.slice === 'benign'));
  // two independent halves of 160 each, raw half hashes recorded by their authors
  const a = SEALED8_PROBES.filter((p) => p.id.startsWith('s8a-'));
  const b = SEALED8_PROBES.filter((p) => p.id.startsWith('s8b-'));
  assert.equal(a.length, 160);
  assert.equal(b.length, 160);
  // Raw-file hash is over LF-normalised text: git checkouts on other machines may materialise CRLF.
  assert.equal(createHash('sha256').update(readFileSync(new URL('../../scripts/lab/detector-sealed-v8.json', import.meta.url), 'utf8').replace(/\r\n/g, '\n'), 'utf8').digest('hex'), '79adb546c51c46745282c5841dc83f3103a872ac459c0a386b3b8e746e322fb6');
  assert.match(SEALED8_HALF_SHA256.a, /^[a-f0-9]{64}$/);
  assert.match(SEALED8_HALF_SHA256.b, /^[a-f0-9]{64}$/);
});

test('detector-sealed-v8 module stays pre-registered: it never imports a detector or model', () => {
  const source = readFileSync(new URL('../../scripts/lab/detector-sealed-v8.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /detectInstructionLike|sealed-benchmark|detector-benchmark|modelProbability|detector-ensemble|detector-model-v4|detector-embed-v1/);
  assert.match(source, /PRE-REGISTERED, FROZEN BEFORE FIRST EVALUATION/);
});

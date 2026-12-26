import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULTS, ENUMS, cfg, effectiveConfig } from '../../src/host/config.js';

/**
 * Round 181 (8.6.131) — cfg() numeric coercion: only a finite number or a non-blank numeric string is a number.
 *
 * Observed on the 8.6.130 source (probe-cfg-r181.mjs, pure function, no store):
 *   cfg({sectionMaxBytes: true}, 'sectionMaxBytes') -> 1        (Number(true));
 *   cfg({sectionMaxBytes: false | '' | '   ' | [] | [5000]}, ...) -> 0 / 0 / 0 / 0 / 5000;
 *   effectiveConfig({ ...all numeric keys: true }) -> every numeric field became 1 (e.g. sectionMaxBytes 1 byte,
 *     indexMaxEntries 1 line, dedupeSimilarity 1); with [] or '' every field became 0;
 *   NaN / Infinity / -Infinity / '200abc' / {} already fell back to the default.
 * The doc comment promises "falling back to the default on absence or a bad value", so booleans, arrays, objects and
 * blank strings must fall back too. Finite numbers (0, negatives — range clamping is the caller's job) and numeric
 * strings ('200', ' 200 ', '1e3', '0x10') still work; booleans, enums and strings keep their existing coercion.
 */
const NUMERIC_KEYS = Object.keys(DEFAULTS).filter((key) => typeof DEFAULTS[key] === 'number');
const BAD = [true, false, [], [5000], [0], {}, '', '   ', '\t', '200abc', 'NaN', NaN, Infinity, -Infinity];

test('there are numeric defaults and every one falls back to its default for a bad value instead of being coerced', () => {
  assert.equal(NUMERIC_KEYS.length, 23, `numeric defaults: ${NUMERIC_KEYS.join(', ')}`);
  const wrong = [];
  for (const key of NUMERIC_KEYS) {
    for (const raw of BAD) {
      const got = cfg({ [key]: raw }, key);
      if (got !== DEFAULTS[key] || Number.isNaN(got)) wrong.push(`${key}=${JSON.stringify(raw)} -> ${String(got)} (want ${DEFAULTS[key]})`);
    }
  }
  assert.deepEqual(wrong.slice(0, 6), [], `${wrong.length} bad-value coercions remain`);
});

test('finite numbers and numeric strings are still accepted, including 0 and negatives (no range opinion at this layer)', () => {
  assert.equal(cfg({ sectionMaxBytes: 4096 }, 'sectionMaxBytes'), 4096);
  assert.equal(cfg({ sectionMaxBytes: '200' }, 'sectionMaxBytes'), 200);
  assert.equal(cfg({ sectionMaxBytes: ' 200 ' }, 'sectionMaxBytes'), 200);
  assert.equal(cfg({ sectionMaxBytes: '1e3' }, 'sectionMaxBytes'), 1000);
  assert.equal(cfg({ sectionMaxBytes: '0x10' }, 'sectionMaxBytes'), 16);
  assert.equal(cfg({ dedupeSimilarity: '0.5' }, 'dedupeSimilarity'), 0.5);
  assert.equal(cfg({ dedupeSimilarity: 0.9 }, 'dedupeSimilarity'), 0.9);
  assert.equal(cfg({ muRetireAfter: 0 }, 'muRetireAfter'), 0, '0 is a valid number');
  assert.equal(cfg({ muAddWeight: 0 }, 'muAddWeight'), 0);
  assert.equal(cfg({ muAddWeight: -5 }, 'muAddWeight'), -5, 'range clamping stays with the caller');
  assert.equal(cfg({ budgetHardRatio: '4' }, 'budgetHardRatio'), 4);
  assert.equal(cfg({ sectionMaxBytes: undefined }, 'sectionMaxBytes'), DEFAULTS.sectionMaxBytes);
  assert.equal(cfg({ sectionMaxBytes: null }, 'sectionMaxBytes'), DEFAULTS.sectionMaxBytes);
  assert.equal(cfg(null, 'sectionMaxBytes'), DEFAULTS.sectionMaxBytes);
});

test('effectiveConfig: a whole config row of booleans / arrays / empty strings leaves every numeric setting at its default', () => {
  const baseline = effectiveConfig({});
  for (const raw of [true, false, [], [4096], {}, '', '   ']) {
    const input = {};
    for (const key of NUMERIC_KEYS) input[key] = raw;
    const out = effectiveConfig(input);
    for (const key of NUMERIC_KEYS) {
      assert.equal(out[key], baseline[key], `${key} with ${JSON.stringify(raw)} must be the default`);
    }
    assert.equal(Object.isFrozen(out), true);
  }
  const valid = effectiveConfig({ sectionMaxBytes: 4096, indexMaxEntries: '150', rulesMaxBytes: ' 512 ', budgetHardRatio: 2, updateCheck: true });
  assert.equal(valid.sectionMaxBytes, 4096);
  assert.equal(valid.indexMaxEntries, 150);
  assert.equal(valid.rulesMaxBytes, 512);
  assert.equal(valid.budgetHardRatio, 2);
  assert.equal(valid.updateCheck, true);
});

test('live refs (getter shape) go through the same rule; booleans, enums and strings keep their existing coercion', () => {
  assert.equal(cfg({ sectionMaxBytes: { get: () => 4096 } }, 'sectionMaxBytes'), 4096, 'a live ref returning a number works');
  assert.equal(cfg({ sectionMaxBytes: { get: () => true } }, 'sectionMaxBytes'), DEFAULTS.sectionMaxBytes, 'a live ref returning true falls back');
  assert.equal(cfg({ sectionMaxBytes: { get: () => '150' } }, 'sectionMaxBytes'), 150);

  // Booleans: only true / 'true' are true (unchanged).
  for (const key of ['updateCheck', 'answerEval', 'allowHardDelete', 'includeGlobal']) {
    assert.equal(cfg({ [key]: true }, key), true);
    assert.equal(cfg({ [key]: 'true' }, key), true);
    for (const raw of ['yes', 1, '1', {}, [], 'false', 0]) assert.equal(cfg({ [key]: raw }, key), false, `${key}=${JSON.stringify(raw)} → false`);
  }
  // Enums: a member is kept, anything else falls back to the default (unchanged).
  assert.equal(cfg({ defaultScope: 'session' }, 'defaultScope'), 'session');
  assert.equal(cfg({ defaultScope: 'bogus' }, 'defaultScope'), 'auto');
  assert.equal(cfg({ recallMode: 'index' }, 'recallMode'), 'index', 'index is a recallMode member');
  assert.equal(cfg({ recallMode: 'auto' }, 'recallMode'), 'off', 'auto is not a recallMode member (first run asserted it was — corrected)');
  assert.equal(cfg({ recallMode: 123 }, 'recallMode'), DEFAULTS.recallMode);
  assert.ok(ENUMS.defaultScope.includes('session'));
  assert.deepEqual(ENUMS.recallMode, ['off', 'index']);
  // Strings: String(raw) coercion is deliberately unchanged (docs note it); a proper string passes through.
  assert.equal(cfg({ vectorEndpoint: 'https://example.invalid/v1' }, 'vectorEndpoint'), 'https://example.invalid/v1');
  assert.equal(cfg({ updateRegistry: 'https://registry.npmmirror.com' }, 'updateRegistry'), 'https://registry.npmmirror.com');
  assert.equal(cfg({ home: '' }, 'home'), '');
  assert.equal(cfg({ userName: 123 }, 'userName'), '123', 'string coercion is unchanged from 8.6.130');
});

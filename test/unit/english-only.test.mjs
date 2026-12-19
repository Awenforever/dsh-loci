import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';

/**
 * The plugin emits English, with one deliberate exception added 2026-12-19: the settings page follows the host
 * language (zh/en), like dsh-panel-dock 1.3.0. Its Chinese labels live only in the ZH_SETTINGS block and cover
 * exactly the settings.* keys; every other surface stays English. The zh dictionary registered with the host is
 * EN plus those overrides, so a zh locale can never turn an English-only page into raw keys.
 *
 * The original guard prevented a concrete failure: the client shipped a full `ZH` dictionary and a zh browser
 * rendered the whole UI in Chinese. Chinese that the plugin *emits* was the problem; Chinese that it *matches*
 * is a feature. locale/zh.json (marketplace/sidebar metadata) still must not exist.
 */
const root = join(import.meta.dirname, '..', '..');
const CJK = /[\u4e00-\u9fff]/;

/** Files where Chinese is input pattern data, not output. */
const PATTERN_DATA = new Set([
  join('src', 'host', 'inject', 'sanitize.js'), // matches Chinese injection/secret shapes
  join('src', 'host', 'inject', 'detector.js'), // bilingual concept lexicons and frames are input pattern data for detection
  // verifyCmd preview matches Chinese prose/expected-output markers in stored command text; the literals are input
  // pattern data for static classification, never output emitted by the plugin.
  join('src', 'host', 'verify-cmd-preview.js'),
  // The answer-quality fixture is the same kind of thing: invented facts and questions that stand in for
  // what a user would write. Making them English to satisfy this gate would dodge the case that matters —
  // this product's retrieval is CJK-heavy, and a fixture that never exercises CJK proves nothing about it.
  join('src', 'host', 'tools', 'answer-eval.js'),
  // The protocol block is a **document**, not runtime output: it is written into the user's AGENTS.md. The gate above
  // is about what the plugin says to the model at run time; this text never enters a tool result. Its language is
  // chosen per phrase rather than per file — precision over purity — so Chinese here is expected, not a leak.
  join('src', 'host', 'protocol.js'),
  // The slash command's display name. `CommandDefinition` exposes only name/description/hint, so the menu column a built-in command fills
  // with its localized label is only reachable for a plugin through the name itself. That string is UI, never model input.
  join('src', 'host', 'commands.js'),
]);

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === '.git') return [];
      return walk(path);
    }
    return /\.(js|mjs)$/.test(entry.name) ? [path] : [];
  });
}

test('only the settings page follows the host language; the rest of the client stays English', () => {
  // 2026-12-19: the operator decided the settings page should be bilingual (zh/en, following the host language,
  // like dsh-panel-dock 1.3.0). Every other surface stays English by the earlier product decision, so the zh
  // overrides are restricted to settings.* keys and live in one clearly delimited ZH_SETTINGS block.
  const client = readFileSync(join(root, 'client.js'), 'utf8').replace(/\r\n/g, '\n');
  const lines = client.split('\n');
  const block = (startPattern, label) => {
    const start = lines.findIndex((line) => startPattern.test(line));
    assert.ok(start >= 0, `${label} must exist`);
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^\s{4}\};/.test(lines[i])) return { start, end: i, keys: new Set([...lines.slice(start + 1, i).join('\n').matchAll(/'([a-zA-Z][\w.]*)':/g)].map((m) => m[1])) };
    }
    throw new Error(`${label} must close`);
  };
  const en = block(/^\s{4}const EN = \{$/, 'the EN dictionary');
  const zhSettings = block(/^\s{4}const ZH_SETTINGS = \{$/, 'the settings zh dictionary');
  const offenders = lines
    .map((line, index) => ({ line, number: index + 1 }))
    .filter((entry) => (entry.number - 1 < zhSettings.start || entry.number - 1 > zhSettings.end) && CJK.test(entry.line))
    .map((entry) => `${entry.number}: ${entry.line.trim().slice(0, 80)}`);
  assert.deepEqual(offenders, [], 'Chinese is allowed only inside ZH_SETTINGS (settings-page overrides)');
  assert.equal(existsSync(join(root, 'locale/zh.json')), false, 'locale/zh.json must not exist; host metadata stays English');
  assert.doesNotMatch(client, /const ZH = \{/, 'a full Chinese dictionary must not exist');
  // Every label the client asks for must exist in English, or the UI shows the raw key.
  const missing = [...new Set([...client.matchAll(/\bt\('([^']+)'\)/g)].map((match) => match[1]))].filter((key) => !en.keys.has(key));
  assert.deepEqual(missing, [], 'every t() key must be defined in EN');
  // ZH_SETTINGS covers exactly the settings.* keys and nothing else: the rest of the UI stays English.
  const enSettings = [...en.keys].filter((key) => key.startsWith('settings.'));
  assert.ok(enSettings.length >= 30, 'the settings page has a substantial dictionary');
  assert.deepEqual([...zhSettings.keys].filter((key) => !key.startsWith('settings.')), [], 'only settings.* keys may be localised');
  assert.deepEqual(enSettings.filter((key) => !zhSettings.keys.has(key)), [], 'every English settings key needs a Chinese label');
  assert.deepEqual([...zhSettings.keys].filter((key) => !en.keys.has(key)), [], 'zh overrides must not invent keys absent from EN');
  assert.match(client, /ctx\.locale\.register\(NS, \{ en: EN, zh: ZH \}\)/, 'the zh dictionary must be registered beside EN');
});

test('source emits no Chinese outside the pattern-data allowlist', () => {
  const offenders = [];
  for (const file of walk(join(root, 'src'))) {
    const relative = file.slice(root.length + 1);
    if (PATTERN_DATA.has(relative)) continue;
    readFileSync(file, 'utf8')
      .replace(/\r\n/g, '\n')
      .split('\n')
      .forEach((line, index) => {
        const trimmed = line.trim();
        if (!CJK.test(line) || /^(\/\/|\*|\/\*)/.test(trimmed)) return;
        offenders.push(`${relative}:${index + 1}: ${trimmed.slice(0, 100)}`);
      });
  }
  assert.deepEqual(offenders, []);
  // A guard that silently allows a file would hide the deletion it exists to catch.
  for (const relative of PATTERN_DATA) {
    assert.ok(CJK.test(readFileSync(join(root, relative), 'utf8')), `${relative} lost its patterns`);
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The panel must be readable in both themes without a second stylesheet.
 *
 * DSH publishes a fixed set of alias tokens and switches their values with the theme; a literal colour chosen for a light page stays light
 * on a dark one, which is exactly how a "dark mode" ends up with invisible text. This test is the guard a page-by-page review cannot be:
 * every colour comes from a token, except two things that legitimately cannot.
 *
 * - **Depth** (box-shadow) may be literal, but every literal shadow needs a dark-theme counterpart, because a light shadow disappears on a
 *   dark surface.
 * - **A data spectrum** may be literal: a fixed hue ramp whose meaning *is* the hue (the axis track). A block opts in with the marker
 *   `theme-check:data-spectrum`, so the exemption is local and greppable rather than a regex on colour syntax.
 * - **A fallback surface** may be literal: one fixed light value and its dark-body counterpart, for hosts that do not publish
 *   the alias tokens at all (old 0.2.x UI), where a token-only background resolves to nothing. A block opts in with the marker
 *   `theme-check:fallback-surface`; the test below additionally requires the dark-body pair to exist.
 */

const root = join(import.meta.dirname, '..', '..');
const client = readFileSync(join(root, 'client.js'), 'utf8').replace(/\r\n/g, '\n');
const LITERAL = /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/;
const SPECTRUM_MARKER = 'theme-check:data-spectrum';
const SURFACE_MARKER = 'theme-check:fallback-surface';

test('no literal colour outside a shadow or a marked data spectrum', () => {
  const lines = client.split('\n');
  const offenders = [];
  lines.forEach((line, index) => {
    if (!LITERAL.test(line)) return;
    const trimmed = line.trim();
    if (trimmed.startsWith('box-shadow') || trimmed.includes('box-shadow:')) return;
    const inSpectrum = lines
      .slice(Math.max(0, index - 10), index + 1)
      .some((candidate) => candidate.includes(SPECTRUM_MARKER));
    if (inSpectrum) return;
    const inSurface = lines
      .slice(Math.max(0, index - 4), index + 1)
      .some((candidate) => candidate.includes(SURFACE_MARKER));
    if (inSurface) return;
    offenders.push(`${index + 1}: ${trimmed.slice(0, 110)}`);
  });
  assert.deepEqual(offenders, [], 'every colour must come from a theme token or a marked spectrum/fallback surface');
});

test('a literal fallback surface always has a dark-body counterpart', () => {
  const fs = client.split('\n');
  const marker = fs.findIndex((line) => line.includes(SURFACE_MARKER));
  assert.ok(marker >= 0, 'the fallback surface exemption is declared');
  const block = fs.slice(marker, marker + 5);
  const light = block.find((line) => line.includes('--loci-card-surface:'));
  const dark = block.find((line) => line.includes('data-ds-dark-theme') && line.includes('--loci-card-surface:'));
  assert.ok(light, 'a literal light surface exists');
  assert.ok(dark, 'the dark-body override sets the same variable');
  assert.notEqual(light.match(/#[0-9a-fA-F]{3,8}/)?.[0], dark.match(/#[0-9a-fA-F]{3,8}/)?.[0], 'light and dark surfaces differ');
});

test('every literal shadow has a dark-theme counterpart', () => {
  const shadowLines = client
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('box-shadow') && LITERAL.test(line) && !line.includes('data-ds-dark-theme'));
  const darkShadows = client
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('data-ds-dark-theme') && line.includes('box-shadow'));
  assert.ok(shadowLines.length > 0, 'this test is worthless if nothing is literal');
  assert.ok(
    darkShadows.length >= shadowLines.length,
    `every literal shadow (${shadowLines.length}) needs a dark variant (found ${darkShadows.length})`,
  );
});

test('dark overrides follow the attribute the presenter sets', () => {
  // A throwaway instance resolves the theme from `prefers-color-scheme`, but the desktop app sets `body[data-ds-dark-theme]`. A media query
  // alone would cover one and silently miss the other.
  assert.match(client, /body\[data-ds-dark-theme\]/, 'dark overrides follow the presenter attribute');
});

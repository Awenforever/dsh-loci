import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

/**
 * Round 43 — the sidebar Memory card used to poll /stats and /knowledge every 30 s, so a fresh write could stay
 * invisible on the card for up to half a minute (observed in round 37). It now polls every 10 s while the window is
 * visible; the useJson hook still skips hidden tabs and reloads once on visibilitychange.
 */
test('MemoryBody polls stats and knowledge every 10s (not 30s), with hidden-tab skipping retained', () => {
  const client = readFileSync(new URL('../../client.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const start = client.indexOf('function MemoryBody(props)');
  assert.ok(start > 0, 'MemoryBody must exist');
  const body = client.slice(start, start + 1600);
  assert.match(body, /const stats = useJson\(`\/stats\$\{sessionQuery\(sessionId, '\?'\)\}`, \{ intervalMs: 10_000 \}\);/);
  assert.match(body, /const knowledge = useJson\(`\/knowledge\?limit=1\$\{sessionQuery\(sessionId, '&'\)\}`, \{ intervalMs: 10_000 \}\);/);
  assert.doesNotMatch(body, /intervalMs: 30_000/, 'the 30s Memory card poll must not come back');
  const hook = client.slice(client.indexOf('function useJson(path, options = {})'), client.indexOf('function useJson(path, options = {})') + 2200);
  assert.match(hook, /document\.hidden\) return;/, 'hidden tabs skip polling');
  assert.match(hook, /addEventListener\('visibilitychange', onVisible\)/, 'returning to the tab triggers an immediate reload');
  assert.match(hook, /setInterval\(tick, intervalMs\)/);
});

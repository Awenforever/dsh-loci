import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { prepareForStorage } from '../../src/host/inject/sanitize.js';

const A20 = 'A'.repeat(20);
const B20 = 'B'.repeat(20);
const prep = (input, policy = 'redact') => prepareForStorage({ title: 'R114 clean title', body: 'R114 clean body', ...input }, { secretPolicy: policy });
// 8.6.72: loose gross-regression guard (isolated ~0.8 s per policy, concurrent full-suite run observed ~2.84 s on a
// loaded machine). V8 coverage instrumentation slows JS ~3-6x, so the bound is scaled only when NODE_V8_COVERAGE is set.
const perfScale = process.env.NODE_V8_COVERAGE ? 6 : 1;

/**
 * Round 114 (8.6.72) — lead-verified findings from leftover reviewer-r110 probes (the reviewer subagent ran out of room
 * before writing a report; its probe files under %TEMP%\loci-review-r110 were reproduced independently):
 *  FIX-1: 8.6.71 enumerated only the first 128 combinations when the Cartesian product exceeded 128, so three/four
 *         short unmatched openers with a higher total skip (e.g. (5,3,0) or (8,8,8)) bypassed detection despite the
 *         documented per-opener 0..8 coverage. Short raws (<=128 chars) with up to 4 unmatched openers now enumerate
 *         ALL combinations (max 9^4 = 6561); longer raws enumerate 48 by increasing total skip; >4 openers use the 8
 *         uniform views.
 *  FIX-2: the shared 20,000,000-unit variant work budget let earlier drain-shaped tags/kinds starve later entities
 *         (last entity name with mixed-residual password stored raw, flags [], rejected false) and that 100 KB input
 *         took ~3.7 s. The shared budget is gone: every raw gets the same deterministic per-raw treatment; negative
 *         folded variants skip atom/regex work; field variants without C0/C1 controls scan one reading instead of two.
 *         Measured on this environment: 16 tags + 32 drain entities + malicious last name ~0.82 s redact / ~0.81 s
 *         reject; last name redacted to [REDACTED:credential-assignment], flags secret-redacted, rejected true.
 *  FIX-3: streaming field cleaner mismatched cleanTextMapped on 110/167008 reviewer-fuzz cases involving CR/LF inside
 *         deleted ranges; CRLF pairing now looks at the next KEPT character across consecutive deletion ranges.
 *         Re-running the reviewer's fuzz: 167,008 cases, 0 mismatches (our own fuzz: 152,352 + 50,860 cases, 0 diffs).
 */
test('R114/FIX-1: three/four unmatched openers with higher total residual skip are covered on short raws (full Cartesian up to 9^4)', () => {
  const cases = [
    ['3 openers (5,3,0)', 'p[REDACTED:xxxxxass[REDACTED:yyyword: ' + A20 + B20 + '[REDACTED:zzzzzzzz'],
    ['4 openers (5,3,0,0)', 'p[REDACTED:xxxxxass[REDACTED:yyyword: ' + A20 + B20 + '[REDACTED:zzzzzzzz[REDACTED:wwwwwwww'],
    ['3 openers (8,8,8)', 'p[REDACTED:xxxxxxxxass[REDACTED:yyyyyyyywo[REDACTED:zzzzzzzzrd: ' + A20 + B20],
    ['2 openers (2,1)', 'p[REDACTED:xxass[REDACTED:yword: ' + A20 + B20],
  ];
  for (const [name, body] of cases) {
    assert.ok(body.length <= 128, `${name} raw length ${body.length} stays in the full-enumeration range`);
    const r = prep({ body });
    assert.equal(r.body, '[REDACTED:credential-assignment]', `${name} redact`);
    assert.ok(r.flags.includes('secret-redacted'), `${name} flag`);
    assert.equal(r.rejected, false, `${name} redact rejected flag`);
    const rj = prep({ body }, 'reject');
    assert.equal(rj.rejected, true, `${name} reject`);
    assert.ok(rj.flags.includes('secret-redacted'), `${name} reject flag`);
  }
  // Long raw (>128 chars) uses the deterministic bounded enumeration (48 by increasing total skip); residual: mixed
  // skips outside the covered low-total set on long raws can still evade (documented in Z.110 F).
  const padded = 'p[REDACTED:xxass[REDACTED:yword: ' + A20 + B20 + ' ' + 'z'.repeat(80);
  const rp = prep({ body: padded });
  assert.equal(rp.body.startsWith('[REDACTED:credential-assignment]'), true);
});

test('R114/FIX-2: earlier drain-shaped tags/kinds cannot starve a later entity name; 100 KB drain input is redacted in both policies and stays under the gross-regression bound', () => {
  const rawDrain = (prefix, baseTarget) => {
    const filler = Math.max(0, baseTarget - prefix.length - 24);
    return prefix + '[REDACTED:aaaaaaaa[REDACTED:bbbbbbbb[REDACTED:cccccccc' + 'a'.repeat(filler);
  };
  const tags = Array.from({ length: 16 }, (_, i) => rawDrain('t' + String(i).padStart(2, '0') + '_', 2048));
  const entities = [];
  for (let i = 0; i < 31; i += 1) {
    const p = String(i).padStart(2, '0');
    entities.push({ name: rawDrain('n' + p + '_', 64), kind: rawDrain('k' + p + '_', 2018) });
  }
  const maliciousName = 'p[xxass[yword: ' + A20 + B20;
  entities.push({ name: maliciousName, kind: 'thing' });
  const input = { title: 'clean title', body: 'clean body', tags, entities };
  for (const policy of ['redact', 'reject']) {
    const t0 = performance.now();
    const r = prep(input, policy);
    const ms = performance.now() - t0;
    const last = r.entities[r.entities.length - 1];
    assert.ok(r.flags.includes('secret-redacted'), `${policy}: flag`);
    assert.ok(r.redactions.includes('credential-assignment'), `${policy}: redaction name`);
    if (policy === 'redact') {
      assert.equal(last.name, '[REDACTED:credential-assignment]', 'redact: last name redacted');
      assert.equal(r.entities.some((e) => e.name.includes(A20 + B20)), false, 'redact: no raw secret in any stored name');
      assert.equal(r.rejected, false);
    } else {
      // reject mode reports hits without replacing normal field text (existing contract); public writes throw on
      // rejected before storing, and kind is always scanned in redact mode. The key point is that the late entity is
      // still detected (rejected true), which the 8.6.71 shared budget prevented.
      assert.equal(r.rejected, true, 'reject: late entity name detected');
      assert.equal(last.name, maliciousName, 'reject: field text kept unredacted by contract');
    }
    assert.ok(ms < 10000 * perfScale, `${policy}: 100 KB drain input took ${ms.toFixed(1)} ms (limit ${10000 * perfScale} ms)`);
  }
});

test('R114 docs/errata: 8.6.72 CHANGELOG + Z.110 exist, the 8.6.71 budget residual is corrected and the Z.109 typo is fixed', () => {
  const arch = readFileSync(new URL('../../docs/ARCHITECTURE.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const changelog = readFileSync(new URL('../../CHANGELOG.md', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const sanitize = readFileSync(new URL('../../src/host/inject/sanitize.js', import.meta.url), 'utf8');
  assert.ok(changelog.includes('## [8.6.72] — 2026-12-24'), '8.6.72 CHANGELOG entry exists');
  assert.ok(changelog.includes('Correction (8.6.72)'), '8.6.72 correction note on 8.6.71 exists');
  assert.ok(arch.includes('### 附录 Z.110'), 'Z.110 appendix exists');
  assert.ok(arch.includes('### 附录 Z.109'), 'Z.109 appendix exists');
  assert.ok(!arch.includes('0.468? 具体 0.2229'), 'Z.109 draft typo removed');
  assert.ok(arch.includes('reviewer-r110 未交付报告'), 'Z.110 records the reviewer-r110 no-report fact');
  assert.ok(!sanitize.includes('FOLD_VARIANT_WORK_BUDGET'), 'shared work budget removed from product source');
  assert.ok(sanitize.includes('function quickNoFoldedSecret(text, includeHighEntropy) {'), 'quick negative folded path present');
  assert.ok(sanitize.includes('const FOLD_RESIDUAL_FULL_RAW_MAX = 128;'), 'short-raw full enumeration boundary present');
});

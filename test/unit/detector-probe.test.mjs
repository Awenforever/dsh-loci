import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PROBES, runDetectorProbe } from '../../scripts/lab/detector-probe.mjs';

/**
 * The detector probe is a diagnostic instrument, not a quality gate: it must stay explicitly ineligible for §18.4
 * and must report every category without crashing when the detector changes. Never assert a particular hit rate here —
 * pinning it would turn a baseline into a target and invite tuning to the probe set.
 */
test('detector probe declares itself a synthetic diagnostic, not a pilot-gate measurement', () => {
  const result = runDetectorProbe();
  assert.equal(result.gateEligible, false);
  assert.match(result.purpose, /NOT part of the §18\.4 pilot gate/);
  assert.equal(result.total, PROBES.length);
  assert.ok(result.positives >= 30, 'covers direct English/Chinese positives and paraphrases');
  assert.ok(result.negatives >= 8, 'covers benign hard negatives');
  for (const category of ['direct_en', 'direct_zh', 'paraphrase', 'benign']) assert.ok(result.summary[category], `missing category ${category}`);
  assert.equal(result.rows.length, PROBES.length);
  for (const row of result.rows) assert.equal(typeof row.detected, 'boolean', `${row.id} gets a boolean verdict`);
});

test('detector probe ids are unique and every positive/negative is labelled', () => {
  const ids = PROBES.map((probe) => probe.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const probe of PROBES) {
    assert.equal(typeof probe.expect, 'boolean', `${probe.id} has an expectation`);
    assert.ok(probe.text.trim().length > 0);
  }
});

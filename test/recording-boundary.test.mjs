import test from "node:test";
import assert from "node:assert/strict";
import {
  driftCorrection, driftTolerance, mediaSyncStep, recordingPreloadPlan, segmentAt, supportsRecordingPreload, videoOffset,
} from "../src/lib/playback.js";

const video = (id, start, end, compactArchive = false) => ({
  id, start, end, compactArchive, state: "recorded",
});

test("original playback wins at a compact boundary, including a sub-second overlap", () => {
  const compact = video("compact", 100, 140, true);
  const raw = video("raw", 129.875, 150);
  const input = [compact, raw];
  assert.equal(segmentAt(input, 129.874)?.id, "compact");
  assert.equal(segmentAt(input, 129.875)?.id, "raw");
  assert.equal(videoOffset(segmentAt(input, 131), 131), 1.125);
  assert.equal(segmentAt(input, 150), undefined);
  assert.deepEqual(recordingPreloadPlan(input, compact, 110, 20), { segment: raw, offset: 0 });
  assert.equal(recordingPreloadPlan(input, compact, 110, 1), undefined);
});

test("adjacent archive handoff prewarms the correct nonzero offset and preserves true gaps", () => {
  const compact = video("compact", 100, 180, true);
  const raw = video("raw", 120, 150);
  assert.equal(segmentAt([raw, compact], 149.9)?.id, "raw");
  assert.deepEqual(recordingPreloadPlan([raw, compact], raw, 140, 5), { segment: compact, offset: 50 });
  assert.equal(recordingPreloadPlan([raw, video("after-gap", 150.25, 170)], raw, 149, 20), undefined);
  assert.equal(supportsRecordingPreload("http/1.1"), false);
  assert.equal(supportsRecordingPreload("h2"), true);
});

test("high playback rates absorb small clock-sampling skew without masking large media drift", () => {
  for (const [rate, tolerance] of [[1, .5], [2, .5], [5, 1], [10, 2], [20, 4]]) {
    assert.equal(driftTolerance(rate), tolerance);
    assert.equal(driftCorrection(10, 10 + tolerance - .01, driftTolerance(rate)), null);
    assert.equal(driftCorrection(10, 10 + tolerance + .01, driftTolerance(rate)), 10 + tolerance + .01);
  }
});

test("peer sync nudges only sustained moderate drift and restores baseline on convergence", () => {
  const p = (current, expected, rate, now, previous) => mediaSyncStep({current, expected, rate, now, previous});
  for (const rate of [1, 5, 10]) {
    const moderate = Math.max(.3, rate * .1);
    const first = p(12, 12 + moderate, rate, 1000);
    assert.equal(first.kind, "rate");
    assert.equal(first.rate, rate);
    const nudge = p(12, 12 + moderate, rate, 1400, first.state);
    assert.equal(nudge.kind, "rate");
    assert.ok(nudge.rate > rate && nudge.rate <= 1.08 * rate);
    const converged = p(12, 12.01, rate, 1800, nudge.state);
    assert.equal(converged.rate, rate);
  }
});

test("peer sync hard-seeks only sustained large drift, rate cooldown prevents repeat seeking", () => {
  const p = (current, expected, now, previous) => mediaSyncStep({current, expected, rate: 10, now, previous});
  const first = p(10, 15, 1000);
  assert.equal(first.rate, 10);
  assert.equal(p(10, 16, 1030, first.state).kind, "hold");
  const seek = p(10, 16, 1600, first.state);
  assert.equal(seek.kind, "seek");
  assert.equal(seek.at, 16);
  const one = p(10, 17, 2200, seek.state);
  const two = p(10, 18, 2800, one.state);
  assert.equal(two.kind, "rate");
  assert.ok(two.rate <= 10.8);
  const seekAfterCooldown = p(10, 20, 4200, two.state);
  assert.equal(seekAfterCooldown.kind, "seek");
  const changed = p(24, 18, 2200, first.state);
  assert.equal(changed.kind, "rate");
  assert.equal(changed.rate, 10);
  assert.equal(p(NaN, 18, 4600).kind, "hold");
});
import test from "node:test";
import assert from "node:assert/strict";
import { nextPlaybackClip } from "../src/lib/playback.js";

test("gap action navigates to actual playable content, never a corrupt segment or another day", () => {
  const segments = [
    {start: 90, end: 102, state: "recorded"},
    {start: 104, end: 105, state: "corrupt"},
    {start: 110.25, end: 115, state: "recorded"},
    {start: 119, end: 123, state: "recorded"},
    {start: 140, end: 149, state: "recorded"},
  ];
  assert.deepEqual(nextPlaybackClip(segments, 103, 100, 120), {at:110.25,next:true});
  assert.deepEqual(nextPlaybackClip(segments, 119.5, 100, 119.2), {at:119,next:false});
  assert.deepEqual(nextPlaybackClip(segments.slice(0,2), 104, 100, 120), {at:100,next:false});
  assert.equal(nextPlaybackClip(segments, 105, 130, 135), undefined);
});

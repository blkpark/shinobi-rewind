import assert from "node:assert/strict";
import test from "node:test";
import { filterRecordedCameras, recordedCameraGroup } from "../src/lib/recordedCameraPicker.js";

const cameras = [
  ...Array.from({ length: 10 }, (_, index) => ({ id: `fixture-${index}`, name: String(index + 1), detector: false })),
  { id: "fixture-door", name: "East Door", detector: false },
];

test("the picker reaches camera nine and searches label, raw name and ID without changing inventory", () => {
  assert.equal(filterRecordedCameras(cameras, "").length, 11);
  assert.deepEqual(filterRecordedCameras(cameras, "ＣＡＭ ９").map(({ id }) => id), ["fixture-8"]);
  assert.deepEqual(filterRecordedCameras(cameras, "fixture-door").map(({ id }) => id), ["fixture-door"]);
  assert.deepEqual(filterRecordedCameras(cameras, "east door").map(({ id }) => id), ["fixture-door"]);
  assert.deepEqual(filterRecordedCameras(cameras, "not configured"), []);
});

test("recorded groups are unique, bounded and inventory ordered without silently adding cameras", () => {
  assert.deepEqual(recordedCameraGroup(cameras, ["fixture-9", "missing", "fixture-4", "fixture-9"], 7), ["fixture-4", "fixture-9"]);
  assert.deepEqual(recordedCameraGroup(cameras, cameras.map(({ id }) => id), 7), cameras.slice(0, 7).map(({ id }) => id));
  assert.deepEqual(recordedCameraGroup(cameras, [], 7), []);
});

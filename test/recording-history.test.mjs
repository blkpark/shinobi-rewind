import assert from "node:assert/strict";
import test from "node:test";
import { nearestRecordingIndex, recordingHistoryAt, recordingHistoryEntries } from "../src/lib/recordingHistory.js";

const date = "2026-02-02";
const t = (hhmmss) => Date.parse(`${date}T${hhmmss}+09:00`) / 1000;
const clip = (id, cameraId, start, end, options = {}) => ({ id, cameraId, start, end, state: "recorded", ...options });

test("history clips the requested KST day, excludes unavailable rows and keeps sub-second seek positions", () => {
  const result = recordingHistoryEntries([
    clip("midnight", "fixture-10", "2026-02-01T23:59:59+09:00", "2026-02-02T00:15:00+09:00"),
    clip("millisecond", "fixture-10", "2026-02-02T15:15:00.125+09:00", "2026-02-02T15:30:00+09:00"),
    clip("ended", "fixture-10", "2026-02-01T23:00:00+09:00", "2026-02-02T00:00:00+09:00"),
    clip("gap", "fixture-10", "2026-02-02T08:00:00+09:00", "2026-02-02T08:15:00+09:00", { state: "gap" }),
    clip("bad", "fixture-10", "2026-02-02T08:00:00+09:00", "2026-02-02T08:15:00+09:00", { state: "corrupt" }),
  ], date, ["fixture-10"]);
  assert.equal(result.length, 2);
  assert.equal(result[0].start, t("00:00:00"));
  assert.equal(result[1].start, t("15:15:00") + 0.125);
  assert.equal(recordingHistoryAt(result, t("00:15:00"), "fixture-10"), undefined);
  assert.equal(nearestRecordingIndex(result, t("15:16:00"), "fixture-10"), 1);
});

test("compact rows only cover playable uncovered time, without crossing camera scopes", () => {
  const compact = clip("compact", "fixture-10", "2026-02-02T08:00:00+09:00", "2026-02-02T08:15:00+09:00", { compactArchive: true });
  const rows = recordingHistoryEntries([
    compact, compact,
    clip("original", "fixture-10", "2026-02-02T08:05:00+09:00", "2026-02-02T08:10:00+09:00"),
    clip("other", "fixture-1", "2026-02-02T08:00:00+09:00", "2026-02-02T08:15:00+09:00"),
  ], date, ["fixture-10"]);
  assert.deepEqual(rows.map((r) => [r.start, r.end, r.compact]), [
    [t("08:00:00"), t("08:05:00"), true], [t("08:05:00"), t("08:10:00"), false], [t("08:10:00"), t("08:15:00"), true],
  ]);
  assert.equal(recordingHistoryAt(rows, t("08:05:00"), "fixture-10").compact, false);
  assert.equal(recordingHistoryAt(rows, t("08:10:00"), "fixture-10").compact, true);
  assert.deepEqual(recordingHistoryEntries([compact], date, ["fixture-1"]), []);
});

import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { cameraLabel, cameraTitle, cameraLimit, resolveCameraSelection, resolveFullCameraSelection } from "../src/lib/camera.js";
import { applyFocus, canCorrectMedia, compactPrimaryLayout, crossedRecordingBoundary, driftCorrection, focusLayout, monotonicMaster, nextSegment, recordingLayoutExpands, recordingToPreload, segmentAt, simultaneousFocus, supportsRecordingPreload, videoOffset } from "../src/lib/playback.js";
import { clampRate, dayState, favoriteCountInRange, favoriteTimelineRanges, filterTimelineFavorites, formatDuration, formatKSTRange, includeCameraScope, kstDateAt, parseFavorites, parseKSTSecond, parseRateDraft, pipMode, rebaseKSTDate, reportDisplayRequest, safeStorageGet, safeStorageSet, serializeFavorites, setSupportedPlaybackRate, shiftMonth, timelineDragTime, timelinePointTime, toggleAudible, transportJump } from "../src/lib/interaction.js";

const segments = [
  { id: "b", state: "recorded", start: "2026-07-15T00:10:00+09:00", end: "2026-07-15T00:20:00+09:00" },
  { id: "a", state: "recorded", start: "2026-07-15T00:00:00+09:00", end: "2026-07-15T00:10:00+09:00" },
  { id: "gap", state: "gap", start: "2026-07-15T00:20:00+09:00", end: "2026-07-15T00:25:00+09:00" },
];
const at = (clock) => Date.parse(`2026-07-15T${clock}+09:00`) / 1000;

test("selects the containing segment and derives its absolute-time offset", () => {
  const segment = segmentAt(segments, at("00:12:30"));
  assert.equal(segment?.id, "b");
  assert.equal(videoOffset(segment, at("00:12:30")), 150);
});

test("corrects only drift over 500ms and rolls to the next recording", () => {
  assert.equal(driftCorrection(5.2, 5.6), null);
  assert.equal(driftCorrection(5.0, 5.6), 5.6);
  assert.equal(nextSegment(segments, at("00:20:00"))?.id, undefined);
  assert.equal(nextSegment(segments, at("00:09:59"))?.id, "b");
});

test("prepares only an adjacent recording near its boundary on a multiplexed connection", () => {
  assert.equal(supportsRecordingPreload("http/1.1"), false);
  assert.equal(supportsRecordingPreload(undefined), false);
  assert.equal(supportsRecordingPreload("h2"), true);
  assert.equal(supportsRecordingPreload("h3"), true);
  assert.equal(recordingToPreload(segments, segments[1], at("00:09:50"), 1), undefined);
  assert.equal(recordingToPreload(segments, segments[1], at("00:09:58"), 1)?.id, "b");
  assert.equal(recordingToPreload(segments, segments[1], at("00:09:50"), 2)?.id, "b");
  assert.equal(recordingToPreload(segments, segments[1], at("00:10:00"), 1), undefined);
  assert.equal(recordingToPreload([...segments, { ...segments[0], id: "later", start: "2026-07-15T00:25:00+09:00" }], segments[0], at("00:19:58"), 1), undefined);
});

test("distinguishes an automatic file boundary from an explicit seek", () => {
  assert.equal(crossedRecordingBoundary(segments[0], at("00:09:59"), at("00:10:00"), 3, 3), true);
  assert.equal(crossedRecordingBoundary(segments[0], at("00:09:59"), at("00:10:00"), 3, 4), false);
  assert.equal(crossedRecordingBoundary(segments[0], at("00:10:00"), at("00:10:01"), 3, 3), false);
});

test("never corrects a stale or currently seeking media element", () => {
  assert.equal(canCorrectMedia("new", "old", false, 4), false);
  assert.equal(canCorrectMedia("new", "new", true, 4), false);
  assert.equal(canCorrectMedia("new", "new", false, 0), false);
  assert.equal(canCorrectMedia("new", "new", false, 1), false);
  assert.equal(canCorrectMedia("new", "new", false, 2), true);
});

test("derives master time from monotonic elapsed time at every playback rate", () => {
  assert.equal(monotonicMaster(100, 1_000, 1, 4_000), 103);
  assert.equal(monotonicMaster(100, 1_000, 5, 4_000), 115);
  assert.equal(monotonicMaster(115, 4_000, .25, 8_000), 116);
});

test("keeps each camera on its own segment through a master-time rollover", () => {
  const first = at("00:09:59");
  const second = at("00:10:01");
  const cameraA = segments;
  const cameraB = [
    { id: "b1", state: "recorded", start: "2026-07-15T00:00:00+09:00", end: "2026-07-15T00:10:00+09:00" },
    { id: "b2", state: "recorded", start: "2026-07-15T00:10:00+09:00", end: "2026-07-15T00:20:00+09:00" },
  ];
  assert.equal(segmentAt(cameraA, first)?.id, "a");
  assert.equal(segmentAt(cameraA, second)?.id, "b");
  assert.equal(segmentAt(cameraB, second)?.id, "b2");
  assert.equal(videoOffset(segmentAt(cameraA, second), second), 1);
  assert.equal(videoOffset(segmentAt(cameraB, second), second), 1);
});

test("simultaneous events use stable camera order for one, two, and six cameras", () => {
  const events = ["CAM-206", "CAM-202", "CAM-204", "CAM-201", "CAM-203", "CAM-205"].map((cameraId) => ({ cameraId, at: "2026-07-15T05:31:03Z" }));
  const ordered = ["CAM-201", "CAM-202", "CAM-203", "CAM-204", "CAM-205", "CAM-206"];
  assert.deepEqual(simultaneousFocus(events.slice(0, 1), Date.parse(events[0].at) / 1000, ordered), ["CAM-206"]);
  assert.deepEqual(simultaneousFocus(events.slice(0, 2), Date.parse(events[0].at) / 1000, ordered), ["CAM-202", "CAM-206"]);
  assert.deepEqual(simultaneousFocus(events, Date.parse(events[0].at) / 1000, ordered), ordered);
  assert.equal(focusLayout(0), "focus-six");
  assert.equal(focusLayout(1), "focus-one"); assert.equal(focusLayout(2), "focus-two"); assert.equal(focusLayout(6), "focus-six");
});

test("packs the primary and five supporting cameras when the grid is not ultra-wide", () => {
  assert.equal(compactPrimaryLayout(2048, 854), true);
  assert.equal(compactPrimaryLayout(1682, 428), false);
  assert.equal(compactPrimaryLayout(667, 916), false);
});

test("pauses only when a recording layout reveals more cameras", () => {
  assert.equal(recordingLayoutExpands("single", "quad"), true);
  assert.equal(recordingLayoutExpands("quad", "primary"), true);
  assert.equal(recordingLayoutExpands("primary", "grid"), false);
  assert.equal(recordingLayoutExpands("grid", "single"), false);
});

test("OFF keeps focus empty and repeat triggers only extend the finite hold", () => {
  const first = applyFocus({ until: {}, pulseUntil: {} }, ["CAM-202"], 100);
  const repeated = applyFocus(first, ["CAM-202"], 101);
  assert.equal(simultaneousFocus([], 100, ["CAM-202"]).length, 0);
  assert.equal(first.pulseUntil["CAM-202"], repeated.pulseUntil["CAM-202"]);
  assert.equal(repeated.until["CAM-202"], 10101);
});

test("events without an end are point triggers, not fabricated ten-second ranges", () => {
  const atSeconds = at("00:12:30");
  const events = [{ cameraId: "CAM-201", at: "2026-07-15T00:12:30+09:00" }];
  assert.deepEqual(simultaneousFocus(events, atSeconds, ["CAM-201"]), ["CAM-201"]);
  assert.deepEqual(simultaneousFocus(events, atSeconds + 1, ["CAM-201"]), []);
	assert.deepEqual(simultaneousFocus(events, atSeconds, ["CAM-201"], atSeconds - 1), ["CAM-201"]);
});

test("a discontinuous seek only triggers a point event at the destination", () => {
  const destination = at("00:20:00");
  const events = [
    { cameraId: "CAM-201", at: "2026-07-15T00:10:00+09:00" },
    { cameraId: "CAM-202", at: "2026-07-15T00:20:00+09:00" },
  ];
  assert.deepEqual(simultaneousFocus(events, destination, ["CAM-201", "CAM-202"], destination - .001), ["CAM-202"]);
});

test("camera labels hide opaque Shinobi monitor IDs", () => {
  const live = { id: "fixture-monitor-k37", name: "201", detector: false };
  const demo = { id: "CAM-201", name: "Camera 1", detector: false };
  assert.deepEqual(cameraLabel(live), { title: "CAM-201", subtitle: "" });
  assert.deepEqual(cameraLabel(demo), { title: "CAM-201", subtitle: "Camera 1" });
  assert.equal(cameraTitle([live], live.id), "CAM-201");
  assert.equal(cameraTitle([], live.id), "알 수 없는 카메라");
});

test("falls back to available cameras when saved IDs are stale", () => {
  const cameras = [
    { id: "opaque-201", name: "201", detector: false },
    { id: "opaque-202", name: "202", detector: false },
  ];
  assert.deepEqual(resolveCameraSelection(cameras, ["CAM-201", "CAM-202"]), ["opaque-201", "opaque-202"]);
  assert.deepEqual(resolveCameraSelection(cameras, ["opaque-202", "CAM-201"]), ["opaque-202"]);
});

test("live and recording links keep seven distinct cameras", () => {
  const cameras = Array.from({ length: 7 }, (_, index) => ({ id: `opaque-${index}`, name: String(201 + index), detector: false }));
  const ids = cameras.map((camera) => camera.id);
  assert.deepEqual(resolveCameraSelection(cameras, [...ids.slice(0, 6), ids[0], ids[6]], cameraLimit), ids);
  assert.deepEqual(resolveCameraSelection(cameras, ids), ids);
  assert.deepEqual(resolveFullCameraSelection(cameras, ids.slice(0, 6)), ids);
  assert.deepEqual(resolveFullCameraSelection(cameras, [ids[6]]), [ids[6]]);
  assert.deepEqual(resolveFullCameraSelection(cameras.slice(0, 6), ids.slice(0, 6)), ids.slice(0, 6));
});

test("favorites survive serialization and corrupt storage fails closed", () => {
  const favorite = { id: "CAM-201:now", cameraId: "CAM-201", at: "2026-07-16T05:31:43.000Z" };
  assert.deepEqual(parseFavorites(serializeFavorites([favorite])), [favorite]);
  assert.deepEqual(parseFavorites("not-json"), []);
  assert.deepEqual(parseFavorites(JSON.stringify([{ id: "bad", cameraId: 1, at: "never" }])), []);
});

test("throwing browser storage fails closed without breaking boot or writes", () => {
  const denied = { getItem() { throw new DOMException("denied", "SecurityError"); }, setItem() { throw new DOMException("full", "QuotaExceededError"); } };
  assert.equal(safeStorageGet(denied, "layout"), null);
  assert.equal(safeStorageSet(denied, "favorite", "[]"), false);
  assert.equal(safeStorageSet(null, "view", "control"), false);
});

test("audio ownership is exclusive and custom speeds use bounded 0.05 steps", () => {
  assert.equal(toggleAudible(null, "CAM-201", true), "CAM-201");
  assert.equal(toggleAudible("CAM-201", "CAM-202", true), "CAM-202");
  assert.equal(toggleAudible("CAM-202", "CAM-201", null), "CAM-202");
  assert.equal(toggleAudible("CAM-202", "CAM-202", true), null);
  assert.equal(clampRate(.1), .25); assert.equal(clampRate(5.2), 5.2); assert.equal(clampRate(20.5), 20); assert.equal(clampRate(1.234), 1.25);
});

test("favorite archive ranges stay exact, localized, and explicit across KST midnight", () => {
  const start = parseKSTSecond("2026-07-15", "23:55:00");
  const end = parseKSTSecond("2026-07-16", "00:10:00");
  assert.equal(formatDuration(900, "ko"), "900초 (15분)");
  assert.equal(formatDuration(900, "en"), "900s (15m)");
  assert.equal(formatKSTRange(start, end, "ko"), "2026-07-15 23:55:00–2026-07-16 00:10:00 · 900초 (15분)");
});

test("unsupported native playback rates fall back without breaking the 20x master clock", () => {
  const media = {
    value: 1,
    get playbackRate() { return this.value; },
    set playbackRate(value) { if (value > 8) throw new RangeError("unsupported"); this.value = value; },
  };
  assert.equal(setSupportedPlaybackRate(media, 20), 8);
  assert.equal(media.playbackRate, 8);
});

test("transport arrows ignore form fields and timeline drag maps one commit target", () => {
  const outside = { key: "ArrowRight", altKey: false, ctrlKey: false, metaKey: false, shiftKey: false, target: { closest: () => null } };
  const inside = { ...outside, target: { closest: () => ({}) } };
  assert.equal(transportJump(outside), 5); assert.equal(transportJump({ ...outside, key: "ArrowLeft" }), -5); assert.equal(transportJump(inside), null);
  assert.equal(timelineDragTime(at("12:00:00"), 100, 1000, 3600), at("11:54:00"));
  assert.equal(timelinePointTime(at("10:00:00"), 350, 100, 1000, 3600), at("10:15:00"));
});

test("favorite jumps preserve selection and restore an available camera scope", () => {
  assert.deepEqual(includeCameraScope(["CAM-201"], "CAM-202", ["CAM-201", "CAM-202"]), ["CAM-201", "CAM-202"]);
  assert.deepEqual(includeCameraScope(["CAM-201"], "missing", ["CAM-201"]), ["CAM-201"]);
  assert.deepEqual(includeCameraScope(["1", "2", "3"], "4", ["1", "2", "3", "4"], 3), ["4", "1", "2"]);
});

test("URL time and custom rate drafts reject temporary or malformed values", () => {
  assert.equal(parseKSTSecond("2026-07-16", "14:31:43"), at("14:31:43") + 86400);
  assert.equal(parseKSTSecond("2026-07-16", ""), null);
  assert.equal(parseKSTSecond("2026-02-30", "10:00"), null);
  assert.equal(parseKSTSecond("2026-07-16", "25:00"), null);
  assert.equal(parseRateDraft(""), null); assert.equal(parseRateDraft("oops"), null); assert.equal(parseRateDraft("1.23"), 1.25);
});

test("recorded playback follows the KST date across midnight", () => {
  assert.equal(kstDateAt(at("23:59:59")), "2026-07-15");
  assert.equal(kstDateAt(at("23:59:59") + 1), "2026-07-16");
  assert.equal(rebaseKSTDate(at("23:59:59") + 1.75, "2026-07-16"), at("23:59:59") + 1.75);
  assert.equal(rebaseKSTDate(at("23:59:59") + .75, "2026-07-16"), at("23:59:59") + 86400);
});

test("calendar month navigation clamps end-of-month dates", () => {
  assert.equal(shiftMonth("2026-01-31", 1), "2026-02-28");
  assert.equal(shiftMonth("2026-03-31", -1), "2026-02-28");
});

test("calendar states distinguish detector off, zero events, missing and partial data", () => {
  assert.equal(dayState({ loading: false, failed: "none", capability: "detector_off", events: 0 }), "detector_off");
  assert.equal(dayState({ loading: false, failed: "none", capability: "available", events: 0 }), "zero_events");
  assert.equal(dayState({ loading: false, failed: "all", capability: "available", events: 0 }), "no_data");
  assert.equal(dayState({ loading: false, failed: "partial", capability: "available", events: 3 }), "partial");
});

test("PiP capability keeps fullscreen and unavailable fallbacks honest", () => {
  assert.equal(pipMode(true, true), "pip");
  assert.equal(pipMode(true, false), "fullscreen");
  assert.equal(pipMode(false, true), "unavailable");
});

test("display requests report actual resolve and rejection outcomes", async () => {
  const messages = [];
  assert.equal(await reportDisplayRequest(() => Promise.resolve(), "opened", "blocked", (message) => messages.push(message)), true);
  assert.equal(await reportDisplayRequest(() => Promise.reject(new Error("denied")), "opened", "blocked", (message) => messages.push(message)), false);
  assert.deepEqual(messages, ["opened", "blocked"]);
});

test("timeline favorites include only global and selected-camera marks on the KST day", () => {
  const favorites = [
    { id: "global", cameraId: null, at: "2026-07-15T05:00:00Z" },
    { id: "selected", cameraId: "CAM-201", at: "2026-07-15T06:00:00Z" },
    { id: "hidden-camera", cameraId: "CAM-202", at: "2026-07-15T07:00:00Z" },
    { id: "hidden-day", cameraId: null, at: "2026-07-14T05:00:00Z" },
  ];
  assert.deepEqual(filterTimelineFavorites(favorites, ["CAM-201"], "2026-07-15").map((item) => item.id), ["global", "selected"]);
  const ranges = favoriteTimelineRanges(favorites, ["CAM-201"], [
    { id: "recorded-1", cameraId: "CAM-201", state: "recorded", start: "2026-07-15T04:55:00Z", end: "2026-07-15T05:10:00Z" },
    { id: "gap-1", cameraId: "CAM-201", state: "gap", start: "2026-07-15T05:55:00Z", end: "2026-07-15T06:10:00Z" },
  ], "2026-07-15");
  assert.deepEqual(ranges, [
    { id: "global:recorded-1", start: "2026-07-15T04:55:00Z", end: "2026-07-15T05:10:00Z", point: "2026-07-15T05:00:00Z" },
    { id: "selected", start: "2026-07-15T06:00:00Z", end: "2026-07-15T06:00:00Z", point: "2026-07-15T06:00:00Z" },
  ]);
});

test("recording rows count favorites inside their camera and time range", () => {
  const favorites = [
    { id: "global", cameraId: null, at: "2026-07-15T05:00:00Z" },
    { id: "same-camera", cameraId: "CAM-201", at: "2026-07-15T05:05:00Z" },
    { id: "other-camera", cameraId: "CAM-202", at: "2026-07-15T05:06:00Z" },
    { id: "at-end", cameraId: "CAM-201", at: "2026-07-15T05:10:00Z" },
  ];
  assert.equal(favoriteCountInRange(favorites, "CAM-201", "2026-07-15T04:55:00Z", "2026-07-15T05:10:00Z"), 2);
  assert.equal(favoriteCountInRange(favorites, "CAM-202", "2026-07-15T04:55:00Z", "2026-07-15T05:10:00Z"), 2);
  assert.equal(favoriteCountInRange(favorites, "CAM-201", "bad", "2026-07-15T05:10:00Z"), 0);
});

test("player and timeline keep bounded recovery, fullscreen, and drag wiring", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const grid = readFileSync(new URL("../src/components/CameraGrid.tsx", import.meta.url), "utf8");
  const timeline = readFileSync(new URL("../src/components/Timeline.tsx", import.meta.url), "utf8");
  const search = readFileSync(new URL("../src/components/SearchView.tsx", import.meta.url), "utf8");
  const styles = readFileSync(new URL("../src/styles.css", import.meta.url), "utf8");
  assert.match(app, /syncVideo\(camera, video, masterRef\.current\).*\), 750\)/s);
  assert.match(app, /setPrimarySyncing\(true\)/);
  assert.match(app, /effectivePlaying = view === "control" && playing && !primarySyncing && !layoutSyncing && !groupSyncing/);
  assert.equal(grid.match(/<video\s/g)?.length, 1);
  assert.match(grid, /data-segment-id=\{segment\.id\}/);
  assert.match(grid, /method: "HEAD"[\s\S]*response\.status === 404[\s\S]*onMediaMissing/);
  assert.match(app, /mediaRecovery\.current[\s\S]*setTimelineRevision/);
  assert.doesNotMatch(app, /Promise\.allSettled\(selected\.map\(\(camera\) => rewindAPI\.(timeline|events)/);
  assert.match(app, /setTimelinePending\(\[\.\.\.selected\]\)[\s\S]*selected\.forEach\(\(camera\) => \{[\s\S]*rewindAPI\.timeline\(date, camera, controller\.signal\)/);
  assert.match(app, /setSegments\(\(items\) => \[\.\.\.items\.filter\(\(item\) => item\.cameraId !== camera\), \.\.\.result\.segments\]\)/);
  assert.match(app, /응답한 카메라부터 표시합니다/);
  assert.match(grid, /동기화 지연[\s\S]*다시 요청/);
  assert.doesNotMatch(grid, /key=\{`\$\{target\.id\}:\$\{seekRevision\}:\$\{retry\}`\}/);
  assert.match(grid, /key=\{.*retry.*count/);
  assert.match(grid, /removeAttribute\("src"\)[\s\S]*video\.load\(\)/);
  assert.match(grid, /onCanPlay[\s\S]*onError/);
  assert.match(grid, /timelinePending\.includes\(camera\.id\)[\s\S]*timelineFailed\.includes\(camera\.id\)/);
  const immersive = readFileSync(new URL("../src/lib/immersive.ts", import.meta.url), "utf8");
  assert.match(immersive, /typeof node.requestFullscreen === "function"/);
  assert.match(immersive, /document.exitFullscreen\(\)/);
  assert.match(immersive, /setMode\("viewport"\)/);
  assert.match(grid, /pictureInPictureEnabled/);
  assert.match(grid, /requestPictureInPicture/);
  assert.match(grid, /reportDisplayRequest/);
  assert.match(app, /ref=\{controlRef\}[\s\S]*viewport-immersive/);
  assert.match(grid, /fullscreenCamera \? ordered\.filter/);
  assert.match(grid, /fullscreenActive \? <ArrowsIn/);
  assert.match(app, /recordingLayoutExpands\(recordingLayout, value\)/);
  assert.match(grid, /layoutSyncing[\s\S]*!mediaIsReady\(camera\.id, target\.id\)[\s\S]*onLayoutSynced/);
  assert.match(styles, /\.control-view\.viewport-immersive \{ display: grid; grid-template-rows: auto minmax\(0, 1fr\) auto;[\s\S]*\.fullscreen-recording/);
  assert.match(grid, /className="camera-actions"[\s\S]*현재 시각 즐겨찾기[\s\S]*소리[\s\S]*PiP[\s\S]*전체화면/);
  assert.match(styles, /\.supporting-camera header \{ display: grid; grid-template-columns: minmax\(0, 1fr\) auto; grid-template-rows: 22px 26px/);
  assert.match(grid, /ResizeObserver/);
  assert.match(grid, /compact-primary/);
  assert.match(grid, /`recording-\$\{recordingLayout\}`/);
  assert.match(app, /max=\{maxRate\}/);
  assert.match(app, /\[\.25, \.5, 1, 2, 5, 10, 20\]/);
  assert.match(app, /TimeJumpControl/);
  assert.match(app, /favoriteRangeLabel/);
  assert.match(app, /className="favorite-range"/);
  assert.match(app, /<RecordingHistory [\s\S]*?onPlay=\{playFromHistory\}/);
  assert.match(timeline, /role="slider"[\s\S]*onPointerDown=.*onPointerMove=.*onPointerUp=.*onKeyDown=/);
  assert.match(timeline, /setPointerCapture/);
  assert.match(timeline, /querySelector<HTMLElement>\("\.timeline-ranges"\)\?\.getBoundingClientRect\(\)/);
  assert.match(timeline, /timelineDragTime/);
  assert.match(timeline, /timelinePointTime/);
  assert.match(timeline, /favoriteTimelineRanges\(favorites, selectedCameraIds, segments, day\)/);
  assert.match(timeline, /className="timeline-favorite-point"/);
  assert.match(timeline, /data-favorite-at=\{item\.point\}/);
  assert.match(timeline, /closest<HTMLElement>\("\[data-favorite-at\]"\)[\s\S]*onSeek\(target\)/);
  assert.match(app, /const removeFavorite = \(favorite: Favorite\)/);
  assert.match(app, /<FavoritesView [\s\S]*?onRemove=\{removeFavorite\}/);
  const favoritesView = readFileSync(new URL("../src/components/FavoritesView.tsx", import.meta.url), "utf8");
  assert.match(favoritesView, /onRemove\(/);
  assert.match(app, /진행 중이거나 검증된 백업은 유지됩니다/);
  assert.match(timeline, /fixed-playhead/);
  assert.match(timeline, /onSeek\(target\)/);
  assert.match(timeline, /event\.stopPropagation\(\)/);
  assert.match(timeline, /end: item\.end \|\| item\.at/);
  assert.match(search, /goMonth\(-1\)[\s\S]*goMonth\(1\)[\s\S]*today/);
  assert.match(search, /value="recorded">\{text\("녹화 있음", "Recorded"\)\}/);
  assert.match(search, /favoriteCountInRange/);
  assert.match(search, /className="record-favorite"/);
  assert.match(app, /const openSearch = \(\) => \{ setSearchMode\("recordings"\); if \(view !== "search"\) setDate\(kstDateAt\(Date\.now\(\) \/ 1000\)\); setView\("search"\); \}/);
  assert.match(search, /원본 구간[\s\S]*formatKSTRange\(second\(artifact\.start\), second\(artifact\.end\), language\)/);
});

test("live view isolates camera sessions and keeps state labels honest", () => {
  const app = readFileSync(new URL("../src/App.tsx", import.meta.url), "utf8");
  const live = readFileSync(new URL("../src/components/LiveView.tsx", import.meta.url), "utf8");
  assert.match(app, /view === "live" \? <LiveView/);
  assert.match(live, /visible\.filter\(\(camera\) => statuses\[camera\.id\] === "live"\)/);
  assert.doesNotMatch(live, /Promise\.all\(\[rewindAPI\.liveCapabilities/);
  assert.match(live, /rewindAPI\.liveCapabilities\(controller\.signal\)\.then\(setCapability\)/);
  assert.match(live, /rewindAPI\.liveCameras\(controller\.signal\)\.then\(\(next\) => \{ setCameras\(next\); setListReady\(true\)/);
  assert.match(live, /visibilitychange/);
  assert.match(live, /retryAll/);
  assert.match(live, /aria-label=\{text\("실시간 화질", "Live quality"\)\}/);
  assert.match(live, /\[\['low', '저화질', 'Low'\], \['high', '고화질', 'High'\]\]/);
  assert.match(live, /const starts = videos\.map\(\(video\) => video\.play\(\)\)/);
  assert.match(live, /const streamQuality: Quality = quality/);
  assert.match(live, /fullscreenActive \? immersive\.close\(\) : immersive\.open\(\)/);
  assert.match(live, /const staleTimer = window\.setInterval\(\(\) => \{\s+markLive\(\);/);
  assert.match(live, /hls\?\.destroy\(\)/);
  assert.match(live, /camera\.hasAudio === false \? `\$\{label\.title\} \$\{text\("음성 없음", "no audio"\)\}`/);
  assert.match(live, /aria-pressed=\{pipActive\}/);
  assert.match(live, /aria-pressed=\{fullscreenActive\}/);
});

test("original footage has priority over overlapping low bitrate footage", () => {
  const low = { id: "low", state: "recorded", compactArchive: true, start: "2026-07-15T00:05:00+09:00", end: "2026-07-15T00:25:00+09:00" };
  assert.equal(segmentAt([low, ...segments], at("00:12:00"))?.id, "b");
  assert.equal(segmentAt([low, ...segments], at("00:21:00"))?.id, "low");
  assert.equal(videoOffset(low, at("00:21:00")), 960);
});

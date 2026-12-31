import test from "node:test";
import assert from "node:assert/strict";
import { advanceRecordingClock, recordingTransitions } from "../src/lib/recordingClock.js";

test("high rate clock stops at compact to original boundary and ignores corrupt markers", () => {
  const segment = (start,end,state="recorded") => ({id:String(start),start,end,state});
  const boundaries=recordingTransitions([{...segment(0,12.5),compactArchive:true},segment(12.25,30),segment(12.1,12.2,"corrupt")]);
  assert.deepEqual(boundaries,[0,12.25,30]);
  assert.equal(advanceRecordingClock({previous:11.8,elapsedMs:100,rate:16,boundaries}),12.25);
  assert.equal(advanceRecordingClock({previous:12.25,elapsedMs:100,rate:16,boundaries}),13.85);
  assert.equal(advanceRecordingClock({previous:28.9,elapsedMs:100,rate:16,boundaries,dayEnd:29}),29);
});

test("small media lag only slows the clock, large samples and suspended timers cannot jump", () => {
  assert.ok(advanceRecordingClock({previous:10,elapsedMs:100,rate:2,decodedAt:10.02}) < 10.2);
  assert.ok(advanceRecordingClock({previous:10,elapsedMs:100,rate:2,decodedAt:10.02}) > 10);
  assert.equal(advanceRecordingClock({previous:10,elapsedMs:100,rate:2,decodedAt:40}),10.2);
  assert.equal(advanceRecordingClock({previous:10,elapsedMs:10000,rate:2,decodedAt:40}),10.6);
});

// Independent UI clock. Never let a large wall-clock tick jump over a playable
// clip boundary, even at the fastest settings.
import { segmentAt } from "./playback.js";

const seconds = s => typeof s === "number" ? s : Date.parse(s) / 1000;

export function recordingTransitions(segments) {
  const points = [...new Set(segments.filter(s => s.state === "recorded").flatMap(s => [seconds(s.start), seconds(s.end)]).filter(Number.isFinite))].sort((a, b) => a - b);
  let previous;
  return points.filter((at) => {
    const id = segmentAt(segments, at)?.id;
    const changed = id !== previous;
    previous = id;
    return changed;
  });
}

function firstBoundary(boundaries, after, before) {
  let low = 0, high = boundaries.length;
  while (low < high) {
    const index = low + ((high - low) >> 1);
    if (boundaries[index] <= after) low = index + 1;
    else high = index;
  }
  return boundaries[low] <= before ? boundaries[low] : before;
}

export function advanceRecordingClock({ previous, elapsedMs, rate, decodedAt, boundaries = [], dayEnd = Infinity }) {
  if (!Number.isFinite(previous) || !Number.isFinite(rate) || rate <= 0) return previous;
  // Preserve forward progress without jumping on a slow callback or a
  // temporarily suspended tab. Actual media is used only as a small correction.
  const elapsed = Math.max(0, Math.min(300, elapsedMs));
  const expectedStep = elapsed * rate / 1000;
  const predicted = previous + expectedStep;
  const skew = (decodedAt ?? predicted) - predicted;
  const supported = Number.isFinite(skew) && Math.abs(skew) <= Math.max(.55, .20 * rate);
  const nudge = supported ? Math.max(-expectedStep * .18, Math.min(expectedStep * .18, skew * .22)) : 0;
  const stoppingPoint = previous < dayEnd && dayEnd <= predicted + nudge ? dayEnd : predicted + nudge;
  return firstBoundary(boundaries, previous, stoppingPoint);
}

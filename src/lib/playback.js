import { cameraLimit } from "./camera.js";

const toSeconds = (value) => typeof value === "number" ? value : Date.parse(value) / 1000;

export function segmentAt(segments, masterSeconds) {
  let best;
  let bestStart = Infinity;
  for (const segment of segments) {
    if (segment.state !== "recorded") continue;
    const start = toSeconds(segment.start);
    if (!(start <= masterSeconds && masterSeconds < toSeconds(segment.end))) continue;
    const rank = best ? Number(Boolean(segment.compactArchive)) - Number(Boolean(best.compactArchive)) : -1;
    if (rank < 0 || (rank === 0 && (start < bestStart || (start === bestStart && segment.id.localeCompare(best.id) < 0)))) {
      best = segment;
      bestStart = start;
    }
  }
  return best;
}

// On a gap, offer an explicit jump without silently skipping on Play.
export function nextPlaybackClip(segments, at, dayStart = -Infinity, dayEnd = Infinity) {
  let next = Infinity, previous = -Infinity;
  for (const segment of segments) {
    if (segment.state !== "recorded") continue;
    const start = Math.max(dayStart, toSeconds(segment.start));
    const end = Math.min(dayEnd, toSeconds(segment.end));
    if (!Number.isFinite(start) || !(start < end)) continue;
    if (start > at) next = Math.min(next, start);
    else if (end <= at) previous = Math.max(previous, start);
  }
  return next !== Infinity ? { at: next, next: true } : previous !== -Infinity ? { at: previous, next: false } : undefined;
}

export function videoOffset(segment, masterSeconds) {
  return segment ? Math.max(0, masterSeconds - toSeconds(segment.start)) : 0;
}

export function driftCorrection(current, expected, tolerance = 0.5) {
  return Math.abs(current - expected) > tolerance ? expected : null;
}

export function driftTolerance(rate) {
  // React and media events sample time independently. Allow a small, bounded
  // wall-clock skew rather than chasing it with a fresh seek at high rates.
  return Math.min(4, Math.max(.5, rate * .2));
}

export function mediaSyncStep({ current, expected, rate, now, previous }) {
  const err = expected - current;
  const state = previous ?? { direction: 0, consecutive: 0, lastSeek: -Infinity, sampledAt: -Infinity };
  if (![err, rate, now].every(Number.isFinite) || rate <= 0 || now - state.sampledAt < 120) return { kind: "hold", state };
  const deadband = Math.max(.14, rate * .035);
  const seekThreshold = Math.max(.85, rate * .3);
  if (Math.abs(err) <= deadband) return { kind: "rate", rate, state: { ...state, direction: 0, consecutive: 0, sampledAt: now } };
  const direction = Math.sign(err);
  const next = { ...state, direction, consecutive: state.direction === direction ? state.consecutive + 1 : 1, sampledAt: now };
  if (Math.abs(err) > seekThreshold && next.consecutive >= 2 && now - state.lastSeek >= 2500) {
    return { kind: "seek", at: expected, state: { direction: 0, consecutive: 0, lastSeek: now, sampledAt: now } };
  }
  // One sample can be a paint/clock scheduling artifact. Wait for a second
  // same-direction sample before adjusting the rate; never raise the clock
  // owner's selected rate using this peer-only correction policy.
  if (next.consecutive < 2) return { kind: "rate", rate, state: next };
  const nudge = Math.max(-.08, Math.min(.08, err / (rate * 2.5)));
  return { kind: "rate", rate: rate * (1 + nudge), state: next };
}

export function canCorrectMedia(targetSegmentId, mediaSegmentId, seeking, readyState) {
  return targetSegmentId === mediaSegmentId && !seeking && readyState >= 2;
}

export function monotonicMaster(anchorMaster, anchorWall, rate, now) {
  return anchorMaster + ((now - anchorWall) / 1000) * rate;
}

export function nextSegment(segments, masterSeconds) {
  return [...segments]
    .filter((segment) => segment.state === "recorded" && toSeconds(segment.start) >= masterSeconds)
    .sort((a, b) => toSeconds(a.start) - toSeconds(b.start) || a.id.localeCompare(b.id))[0];
}

export function supportsRecordingPreload(protocol) {
  return protocol === "h2" || protocol === "h3";
}

export function recordingToPreload(segments, current, masterSeconds, rate) {
  return recordingPreloadPlan(segments, current, masterSeconds, rate)?.segment;
}

export function recordingPreloadPlan(segments, current, masterSeconds, rate) {
  const end = toSeconds(current.end);
  const limit = Math.min(end, masterSeconds + 8 * rate);
  const boundaries = new Set(end <= limit && end > masterSeconds ? [end] : []);
  if (current.compactArchive) {
    // An original can interrupt a compact recording before that recording ends.
    for (const candidate of segments) {
      if (candidate.state !== "recorded" || candidate.compactArchive) continue;
      const start = toSeconds(candidate.start);
      if (masterSeconds < start && start <= limit) boundaries.add(start);
    }
  }
  for (const boundary of [...boundaries].sort((a, b) => a - b)) {
    const segment = segmentAt(segments, boundary);
    if (segment && segment.id !== current.id) return { segment, offset: videoOffset(segment, boundary) };
  }
  return undefined;
}

export function crossedRecordingBoundary(segment, previousMaster, master, previousSeek, seek) {
  const start = toSeconds(segment.start);
  return seek === previousSeek && previousMaster < start && start <= master;
}

export function simultaneousFocus(events, atSeconds, orderedIds, previousSeconds) {
  const active = new Set(events.filter((event) => {
    const start = toSeconds(event.at);
    if (event.end) return start <= atSeconds && atSeconds <= toSeconds(event.end);
    if (previousSeconds === undefined) return start === atSeconds;
    return previousSeconds <= atSeconds ? previousSeconds < start && start <= atSeconds : start === atSeconds;
  }).map((event) => event.cameraId));
  return orderedIds.filter((id) => active.has(id));
}

export function applyFocus(state, ids, now, hold = 10000) {
  const next = { until: { ...state.until }, pulseUntil: { ...state.pulseUntil } };
  for (const id of ids) {
    const active = (state.until[id] || 0) > now;
    next.until[id] = now + hold;
    if (!active) next.pulseUntil[id] = now + 1100;
  }
  return next;
}

export function expireFocus(state, now) {
  const until = Object.fromEntries(Object.entries(state.until).filter(([, value]) => value > now));
  const pulseUntil = Object.fromEntries(Object.entries(state.pulseUntil).filter(([, value]) => value > now));
  return { until, pulseUntil };
}

export function focusLayout(count) {
  if (count === 0) return "focus-six";
  if (count === 1) return "focus-one";
  if (count === 2) return "focus-two";
  if (count <= 4) return "focus-four";
  return "focus-six";
}

export function compactPrimaryLayout(width, height) {
  return width > 980 && height > 0 && width / height < 2.8;
}

export function recordingLayoutExpands(current, next) {
  const size = (layout) => layout === "single" ? 1 : layout === "quad" ? 4 : cameraLimit;
  return size(next) > size(current);
}

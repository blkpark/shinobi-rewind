// @ts-check
import { parseKSTSecond } from "./interaction.js";

/** @typedef {{ id: string; cameraId: string; start: number; end: number; compact: boolean }} HistoryEntry */

/**
 * Produce the exact playable portions within the KST day. Where an original
 * overlaps a compact copy, playback uses the original, so don't offer that
 * interval as a low-bitrate result.
 * @param {readonly import("./types").Segment[]} segments
 * @param {string} date
 * @param {readonly string[]} scope
 * @returns {HistoryEntry[]}
 */
export function recordingHistoryEntries(segments, date, scope) {
  const dayStart = parseKSTSecond(date, "00:00:00");
  if (dayStart === null || scope.length === 0) return [];
  const dayEnd = dayStart + 86400, selected = new Set(scope);
  /** @type {HistoryEntry[]} */
  const entries = [];
  const keys = new Set();
  for (const segment of segments) {
    if (segment.state !== "recorded" || !selected.has(segment.cameraId)) continue;
    const start = Math.max(dayStart, Date.parse(segment.start) / 1000);
    const end = Math.min(dayEnd, Date.parse(segment.end) / 1000);
    if (!(start < end)) continue;
    const id = JSON.stringify([segment.cameraId, segment.id, start, end]);
    if (keys.has(id)) continue;
    keys.add(id);
    entries.push({ id, cameraId: segment.cameraId, start, end, compact: segment.compactArchive === true });
  }

  /** @type {Map<string, Array<{ start: number; end: number }>>} */
  const originalRanges = new Map();
  const ordered = entries.sort((a, b) => a.start - b.start || Number(a.compact) - Number(b.compact) || a.end - b.end || a.id.localeCompare(b.id));
  for (const entry of ordered) {
    if (entry.compact) continue;
    const union = originalRanges.get(entry.cameraId) ?? [];
    const tail = union[union.length - 1];
    if (tail && tail.end >= entry.start) tail.end = Math.max(tail.end, entry.end);
    else union.push({ start: entry.start, end: entry.end });
    originalRanges.set(entry.cameraId, union);
  }
  return ordered.flatMap((entry) => {
    if (!entry.compact) return [entry];
    let cursor = entry.start;
    /** @type {HistoryEntry[]} */
    const visible = [];
    for (const original of originalRanges.get(entry.cameraId) ?? []) {
      if (original.end <= cursor) continue;
      if (original.start >= entry.end) break;
      if (original.start > cursor) visible.push({ ...entry, id: `${entry.id}:${cursor}`, start: cursor, end: original.start });
      cursor = Math.max(cursor, original.end);
      if (cursor >= entry.end) break;
    }
    if (cursor < entry.end) visible.push({ ...entry, id: `${entry.id}:${cursor}`, start: cursor });
    return visible;
  }).sort((a, b) => a.start - b.start || Number(a.compact) - Number(b.compact) || a.end - b.end || a.id.localeCompare(b.id));
}

/** @param {HistoryEntry[]} entries @param {number} at @param {string} camera */
export function recordingHistoryAt(entries, at, camera) {
  return entries.find((entry) => entry.cameraId === camera && entry.start <= at && at < entry.end);
}

/** @param {HistoryEntry[]} entries @param {number} at @param {string} camera */
export function nearestRecordingIndex(entries, at, camera) {
  const current = recordingHistoryAt(entries, at, camera);
  if (current) return entries.indexOf(current);
  let closest = -1, distance = Infinity;
  const preferredExists = entries.some((entry) => entry.cameraId === camera);
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (preferredExists && entry.cameraId !== camera) continue;
    const from = at < entry.start ? entry.start - at : Math.max(0, at - entry.end);
    if (from >= distance) continue;
    closest = i;
    distance = from;
  }
  return closest;
}

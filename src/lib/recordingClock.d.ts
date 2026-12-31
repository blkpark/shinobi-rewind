import type { PlaybackSegment } from "./playback.js";
export function recordingTransitions(segments: PlaybackSegment[]): number[];
export function advanceRecordingClock(input: {previous: number; elapsedMs: number; rate: number; decodedAt?: number; boundaries?: number[]; dayEnd?: number}): number;

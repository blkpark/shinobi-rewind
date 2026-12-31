// @ts-check
import { cameraLabel } from "./camera.js";

/** @param {string} input */
function normalized(input) {
  return input.normalize("NFKC").toLowerCase().replace(/[\s_\-]+/g, "");
}

/** @param {readonly import("./types").Camera[]} cameras @param {string} query */
export function filterRecordedCameras(cameras, query) {
  const raw = query.normalize("NFKC").trim();
  const standardLabel = /^cam[\s_-]*\d+$/i.test(raw) ? normalized(raw) : null;
  const tokens = raw.split(/\s+/).map(normalized).filter(Boolean);
  return cameras.filter((camera) => {
    const label = cameraLabel(camera);
    const fields = [camera.id, camera.name, label.title, label.subtitle].map(normalized);
    if (standardLabel) return fields.some((field) => field.startsWith(standardLabel));
    return tokens.every((token) => fields.some((field) => field.includes(token)));
  });
}

/** @param {readonly import("./types").Camera[]} cameras @param {readonly string[]} requested @param {number} limit */
export function recordedCameraGroup(cameras, requested, limit) {
  const max = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
  const wanted = new Set(requested);
  return [...new Set(cameras.map(({ id }) => id).filter((id) => wanted.has(id)))].slice(0, max);
}

#!/usr/bin/env python3
"""Index motion in one closed local recording. Does not modify the recording."""
import argparse
import contextlib
import datetime as dt
import json
import math
import os
from pathlib import Path
import re
import selectors
import stat
import subprocess
import sys
import tempfile
import time

CAMERA = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
DEFAULTS = {"fps": 2, "width": 160, "height": 90, "pixel_delta": 25,
            "area_fraction": .015, "min_active_frames": 2, "join_gap_ms": 1000,
            "regions": [[0, 0, 1, 1]]}
MAX_EVENTS = 500
LOCAL_INPUT = ["-protocol_whitelist", "file,pipe", "-f", "mov", "-enable_drefs", "0"]


def parameters(config, camera):
    if not isinstance(config, dict) or set(config) - {"defaults", "cameras"}:
        raise ValueError("invalid motion configuration")
    default = config.get("defaults", {})
    cameras = config.get("cameras", {})
    if not isinstance(default, dict) or not isinstance(cameras, dict) or not all(
            isinstance(k, str) and CAMERA.fullmatch(k) and isinstance(v, dict) for k, v in cameras.items()):
        raise ValueError("invalid camera or default settings")
    chosen = {**DEFAULTS, **default, **cameras.get(camera, {})}
    if set(chosen) != set(DEFAULTS):
        raise ValueError("unknown motion setting")
    for k, lo, hi in (("fps", 1, 4), ("width", 80, 192), ("height", 45, 108),
                      ("pixel_delta", 10, 70), ("min_active_frames", 2, 8), ("join_gap_ms", 0, 5000)):
        if type(chosen[k]) is not int or not lo <= chosen[k] <= hi:
            raise ValueError("motion setting outside bounds: " + k)
    a = chosen["area_fraction"]
    if type(a) not in (int, float) or not .004 <= a <= .35:
        raise ValueError("motion area outside bounds")
    regions = chosen["regions"]
    if not isinstance(regions, list) or not 1 <= len(regions) <= 8:
        raise ValueError("expected one to eight motion regions")
    for r in regions:
        if (not isinstance(r, list) or len(r) != 4 or
                any(type(v) not in (int, float) or not math.isfinite(v) or not 0 <= v <= 1 for v in r) or
                min(r[2:]) < .05 or r[0] + r[2] > 1.0000001 or r[1] + r[3] > 1.0000001):
            raise ValueError("invalid normalized motion region")
    return chosen


def mask_positions(p):
    width, height = p["width"], p["height"]
    region_masks = []
    for x, y, w, h in p["regions"]:
        startx, endx = int(x * width), min(width, math.ceil((x + w) * width))
        starty, endy = int(y * height), min(height, math.ceil((y + h) * height))
        region_masks.append(tuple(yy * width + xx for yy in range(starty, endy) for xx in range(startx, endx)))
    return region_masks


def meaningful_change(old, new, p, masks):
    # Median shift across the entire scene rejects exposure changes even when
    # the regions of interest intentionally cover only small patches.
    hist = [0] * 511
    for i in range(0, len(old), 4):
        hist[new[i] - old[i] + 255] += 1
    halfway = (len(old) + 3) // 8
    total = 0
    adjustment = 0
    for i, n in enumerate(hist):
        total += n
        if total > halfway:
            adjustment = i - 255
            break
    threshold = p["pixel_delta"]
    # Whole-frame abrupt gain with clipping can leave false residuals even
    # after median alignment; do not interpret that frame pair as movement.
    if abs(adjustment) >= threshold and (
            sum(hist[255 + threshold:]) + sum(hist[:256 - threshold])) >= .62 * ((len(old) + 3) // 4):
        return False
    width = p["width"]
    for mask in masks:
        if not mask:
            continue
        pixels = set(i for i in mask if abs(new[i] - old[i] - adjustment) >= threshold)
        needed = max(6, math.ceil(len(mask) * p["area_fraction"]))
        if len(pixels) < needed:
            continue
        # Region-only scattered hot pixels are not motion: use a local spatial
        # neighbor and require the supported changed area to reach the threshold.
        neighbors = sum(1 for i in pixels if (i - width in pixels or i + width in pixels
                        or (i % width and i - 1 in pixels)
                        or (i % width != width - 1 and i + 1 in pixels)))
        if neighbors >= needed:
            return True
    return False


def motion_events(frames, p, start, end):
    events = []
    masks = mask_positions(p)
    old = None
    first = last = None
    run = 0

    def flush():
        nonlocal first, last, run
        if first is not None and run >= p["min_active_frames"]:
            if events and first - events[-1].get("endMs", events[-1]["atMs"]) <= p["join_gap_ms"]:
                if last > events[-1]["atMs"]:
                    events[-1]["endMs"] = last
            else:
                entry = {"atMs": first}
                if last > first:
                    entry["endMs"] = last
                events.append(entry)
            if len(events) > MAX_EVENTS:
                # No silently truncated clip: retry with lower sensitivity.
                raise ValueError("motion event limit exceeded")
        first = last = None
        run = 0

    for i, frame in enumerate(frames):
        at = start + round(i * 1000 / p["fps"])
        if at >= end:
            continue
        if old is not None and meaningful_change(old, frame, p, masks):
            if first is None:
                first = at
            last = at
            run += 1
        elif first is not None:
            flush()
        old = frame
    if first is not None:
        flush()
    return events


def source_stat(path, age):
    if not path.is_absolute() or path.resolve(strict=True) != path or path.suffix.lower() not in (".mp4", ".mov", ".m4v"):
        raise ValueError("expected a canonical local MP4 or MOV path")
    s = path.lstat()
    if not stat.S_ISREG(s.st_mode) or not 1 <= s.st_size <= 32 * 1024**3 or time.time() - s.st_mtime < age:
        raise ValueError("source must be a closed ordinary recording")
    return s.st_dev, s.st_ino, s.st_size, s.st_mtime_ns


def inspect(path):
    cmd = ["ffprobe", "-v", "error", *LOCAL_INPUT, "-select_streams", "v:0",
           "-show_entries", "format=duration:stream=width,height,codec_name,duration", "-of", "json", str(path)]
    result = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True, check=True, timeout=20)
    data = json.loads(result.stdout)
    stream = data["streams"][0]
    duration = float(stream.get("duration", data["format"]["duration"]))
    if (not math.isfinite(duration) or not 1 <= duration <= 7200 or
            not 1 <= stream["width"] <= 4096 or not 1 <= stream["height"] <= 2160 or
            stream["codec_name"] not in {"h264", "hevc", "av1", "mpeg4", "mjpeg", "vp9"}):
        raise ValueError("unsupported source duration or video geometry")
    return round(duration * 1000)


def decoded_frames(path, p, duration_ms):
    width, height, fps = p["width"], p["height"], p["fps"]
    stride = width * height
    limit = math.ceil(duration_ms * fps / 1000)
    # Restrict nested protocols and disable MOV external data references.
    cmd = ["ffmpeg", "-nostdin", "-v", "error", "-xerror", *LOCAL_INPUT,
           "-threads", "1", "-filter_threads", "1", "-i", str(path), "-map", "0:v:0",
           "-an", "-sn", "-dn", "-vf", f"fps=fps={fps}:start_time=0,scale={width}:{height},format=gray",
           "-frames:v", str(limit), "-threads", "1", "-pix_fmt", "gray", "-f", "rawvideo", "pipe:1"]
    deadline = time.monotonic() + min(900, max(30, duration_ms / 1000 * 2))
    frames = 0
    chunk = bytearray()
    with subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as proc:
        try:
            with selectors.DefaultSelector() as sel:
                sel.register(proc.stdout, selectors.EVENT_READ)
                while True:
                    remaining = deadline - time.monotonic()
                    if remaining <= 0 or not sel.select(remaining):
                        raise TimeoutError("motion decoding exceeded deadline")
                    buf = os.read(proc.stdout.fileno(), 65536)
                    if not buf:
                        break
                    chunk.extend(buf)
                    while len(chunk) >= stride:
                        if frames >= limit:
                            raise ValueError("unexpected motion frame count")
                        frame = bytes(chunk[:stride])
                        del chunk[:stride]
                        frames += 1
                        yield frame
            if proc.wait(timeout=max(.1, deadline - time.monotonic())) or chunk or frames < max(2, limit - 1):
                raise ValueError("motion decoding failed or was incomplete")
        finally:
            if proc.poll() is None:
                proc.kill()
                proc.wait()


def publish(root, camera, doc):
    if not root.is_absolute() or root.resolve(strict=True) != root or not root.is_dir():
        raise ValueError("expected a canonical pre-existing motion index directory")
    day = dt.datetime.fromtimestamp(doc["startMs"] / 1000, dt.timezone.utc).date().isoformat()
    device = root.stat().st_dev
    folder = root
    for name in (day, camera):
        folder = folder / name
        folder.mkdir(mode=0o755, exist_ok=True)
        s = folder.lstat()
        if not stat.S_ISDIR(s.st_mode) or s.st_dev != device:
            raise ValueError("invalid motion index directory")
    result = folder / f'{doc["startMs"]}.json'
    with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=folder, prefix=".motion-", delete=False) as stream:
        private = Path(stream.name)
        try:
            stream.write(json.dumps(doc, separators=(",", ":")) + "\n")
            stream.flush()
            os.fsync(stream.fileno())
            os.chmod(private, 0o644)
            try:
                os.link(private, result, follow_symlinks=False)  # atomic, no replacement
            except FileExistsError:
                st = result.lstat()
                if not stat.S_ISREG(st.st_mode) or st.st_dev != device or st.st_size > 65536 or json.loads(result.read_text()) != doc:
                    raise ValueError("conflicting motion index exists") from None
                return "already_present"
            fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        finally:
            private.unlink(missing_ok=True)
    return "published"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", required=True, type=Path)
    parser.add_argument("--camera", required=True)
    parser.add_argument("--start", required=True, type=dt.datetime.fromisoformat)
    parser.add_argument("--source", required=True, type=Path)
    parser.add_argument("--config", type=Path)
    parser.add_argument("--min-closed-age", type=int, default=2700)
    parser.add_argument("--apply", action="store_true")
    args = parser.parse_args()
    if (not CAMERA.fullmatch(args.camera) or args.start.tzinfo is None or args.start.microsecond % 1000 or
            not 2001 <= args.start.astimezone(dt.timezone.utc).year <= 2099 or not 60 <= args.min_closed_age <= 86400):
        parser.error("invalid camera, closed age or timezone-aware clip start")
    if args.config and args.config.stat().st_size > 128 * 1024:
        parser.error("motion configuration exceeds limit")
    p = parameters(json.loads(args.config.read_text()) if args.config else {}, args.camera)
    if sys.platform.startswith("linux"):
        os.nice(15)
    source = source_stat(args.source, args.min_closed_age)
    duration = inspect(args.source)
    start = round(args.start.timestamp() * 1000)
    end = start + duration
    with contextlib.closing(decoded_frames(args.source, p, duration)) as frames:
        events = motion_events(frames, p, start, end)
    if source_stat(args.source, args.min_closed_age) != source:
        raise ValueError("source changed during motion scan")
    doc = {"version": 1, "startMs": start, "endMs": end, "events": events}
    state = publish(args.root, args.camera, doc) if args.apply else "dry_run"
    print(json.dumps({"state": state, "events": len(events), "durationMs": duration}))


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, IndexError, KeyError, subprocess.SubprocessError, TimeoutError) as error:
        print(json.dumps({"state": "failed", "reason": type(error).__name__}), file=sys.stderr)
        sys.exit(1)

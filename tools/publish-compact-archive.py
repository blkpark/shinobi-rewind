#!/usr/bin/env python3
"""Publish one closed recording into a separate, size-limited archive.
The caller supplies authoritative camera ID and absolute clip start. No source deletion.
"""
import argparse
from contextlib import ExitStack
import fcntl
import hashlib
import json
import math
import os
from pathlib import Path
import re
import stat
import subprocess
import tempfile
import time
from datetime import datetime, timezone

CAMERA = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
PROFILES = {"720-400": (720, 8, 400, 440), "540-400": (540, 12, 400, 440),
            "720-620": (720, 10, 620, 680)}

def run(exe, argv, timeout):
    return subprocess.run([exe, *argv], check=True, stdout=subprocess.PIPE,
                          stderr=subprocess.PIPE, text=True, timeout=timeout).stdout

def probe(src):
    p = json.loads(run("ffprobe", ["-v", "error", "-show_streams", "-show_format", "-of", "json", str(src)], 30))
    return float(p["format"]["duration"]), p["streams"]

def tree_allocated(root, device):
    total = 0
    for directory, folders, files in os.walk(root):
        folders[:] = [d for d in folders if (item := os.lstat(Path(directory) / d)).st_dev == device and stat.S_ISDIR(item.st_mode)]
        total += os.lstat(directory).st_blocks * 512
        for f in files:
            item = os.lstat(Path(directory) / f)
            if item.st_dev == device:
                total += item.st_blocks * 512
    return total

def checked_directory(path, device):
    if path.exists() or path.is_symlink():
        st = path.lstat()
        if not stat.S_ISDIR(st.st_mode) or st.st_dev != device:
            raise ValueError("archive path isn't an ordinary directory on the pinned filesystem")
    else:
        path.mkdir(mode=0o755)

def enforce_budget(args, extra, device):
    fs = os.statvfs(args.root)
    used = (fs.f_blocks - fs.f_bfree) * fs.f_frsize
    avail = fs.f_bavail * fs.f_frsize
    if used + extra >= (used + avail) * args.disk_percent / 100:
        raise ValueError("archive disk usage ceiling reached")
    if tree_allocated(args.root, device) + extra >= args.max_bytes:
        raise ValueError("compact archive allocation ceiling reached")

def check_deadline(deadline):
    if deadline is not None and datetime.now(timezone.utc) >= deadline:
        raise RuntimeError("compact write deadline reached")


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("--root", type=Path, required=True, help="dedicated compact archive directory, never the favorites directory")
    p.add_argument("--mount", type=Path, required=True)
    p.add_argument("--mount-id", required=True, help="expected mount identity marker value under the compact root")
    p.add_argument("--camera", required=True)
    p.add_argument("--start", required=True, help="authoritative ISO8601 start, with offset")
    p.add_argument("--source", type=Path, required=True)
    p.add_argument("--min-closed-age", type=int, default=2700)
    p.add_argument("--profile", choices=PROFILES, default="720-400")
    p.add_argument("--max-bytes", type=int, required=True)
    p.add_argument("--disk-percent", type=int, required=True)
    p.add_argument("--deadline", type=datetime.fromisoformat, help="absolute write deadline (including timezone)")
    p.add_argument("--parallel-workers", type=int, choices=(1, 2, 3), default=1)
    p.add_argument("--preset", choices=("medium", "veryfast"), default="medium")
    p.add_argument("--apply", action="store_true")
    a = p.parse_args()
    if a.deadline is not None and a.deadline.tzinfo is None:
        p.error("deadline requires a timezone")
    check_deadline(a.deadline)
    if not CAMERA.fullmatch(a.camera) or a.min_closed_age < 0 or a.max_bytes <= 0 or not 1 <= a.disk_percent <= 80:
        p.error("invalid camera or unsafe budgets")
    start = datetime.fromisoformat(a.start)
    if start.tzinfo is None or start.microsecond % 1000 or not 2001 <= start.year <= 2099:
        p.error("start requires a timezone and at most millisecond precision")
    start = start.astimezone(timezone.utc)
    if a.root.is_symlink() or a.mount.is_symlink() or not a.root.exists() or not os.path.ismount(a.mount):
        raise ValueError("expected real, mounted archive disk and dedicated output directory")
    a.root, a.mount = a.root.resolve(), a.mount.resolve()
    rs, ms = a.root.stat(), a.mount.stat()
    if a.root == a.mount or not a.root.is_relative_to(a.mount) or rs.st_dev != ms.st_dev:
        raise ValueError("archive root is not under the expected disk")
    marker = a.root / ".compact-archive-id"
    if marker.is_symlink() or not marker.is_file() or marker.read_text(encoding="utf-8").strip() != a.mount_id:
        raise ValueError("archive identity marker mismatch")
    source = a.source
    ss = source.lstat()
    if not stat.S_ISREG(ss.st_mode) or ss.st_dev == ms.st_dev or time.time() - ss.st_mtime < a.min_closed_age:
        raise ValueError("source must be a closed regular file on a different disk")
    duration, streams = probe(source)
    if not math.isfinite(duration) or not 1 <= duration <= 7200 or not any(x["codec_type"]=="video" for x in streams):
        raise ValueError("source duration or video stream invalid")
    h, fps, bitrate, maxrate = PROFILES[a.profile]
    estimate = math.ceil((duration+3)*maxrate*1000/8*1.03)+1_048_576
    enforce_budget(a, estimate, ms.st_dev)
    if not a.apply:
        print(json.dumps({"state":"dry_run","duration":duration,"maximum_reserved_bytes":estimate}))
        return
    check_deadline(a.deadline)
    # The global lock serializes quota checks and adoption; slots bound the
    # number of encoders, including concurrent operators. Identity locking
    # prevents a concurrent call from touching the same clip or temp file.
    policy = a.root / ".compact-publish.lock"
    with ExitStack() as slots:
        with policy.open("a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            check_deadline(a.deadline)
            start_ms = int(start.timestamp()*1000)
            slot = None
            for i in range(a.parallel_workers):
                fd = (a.root / f".compact-worker-{i}.lock").open("a")
                try:
                    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
                except BlockingIOError:
                    fd.close()
                    continue
                slot = slots.enter_context(fd)
                break
            if slot is None:
                raise ValueError("all archive worker slots are allocated")
            shard = hashlib.sha256(f"{a.camera}:{start_ms}".encode()).hexdigest()[:2]
            identity = slots.enter_context((a.root / f".compact-identity-{shard}.lock").open("a"))
            fcntl.flock(identity, fcntl.LOCK_EX | fcntl.LOCK_NB)
            # Keep enough reserved for the worst-case remaining encodes even
            # while their partially-written bytes race with our disk snapshot.
            largest_rate = max(profile[3] for profile in PROFILES.values())
            headroom = (a.parallel_workers - 1) * (math.ceil(7203*largest_rate*1000/8*1.03)+1_048_576)
            enforce_budget(a, estimate + headroom, ms.st_dev)
            day = a.root / start.date().isoformat()
            checked_directory(day, ms.st_dev)
            cam = day / a.camera
            checked_directory(cam, ms.st_dev)
            existing = list(cam.glob(f"{start_ms}-*.mp4"))
            if existing:
                valid = re.compile(rf"{start_ms}-[0-9]{{1,7}}-[0-9a-f]{{64}}\.mp4")
                if len(existing) != 1 or not valid.fullmatch(existing[0].name) or not stat.S_ISREG(existing[0].lstat().st_mode) or existing[0].stat().st_size <= 0:
                    raise ValueError("invalid or duplicate published file")
                print(json.dumps({"state":"already_present","start_ms":start_ms}))
                return
        # A service restart can leave only this attempt's private temp file.
        # Whole-service process-group shutdown plus the identity lock prevents an
        # active encoder from sharing this slot with a retry.
        for old in cam.glob(f".compact-{start_ms}-*.part"):
            if stat.S_ISREG(old.lstat().st_mode):
                old.unlink()
        fd, part = tempfile.mkstemp(dir=cam, prefix=f".compact-{start_ms}-", suffix=".part")
        os.close(fd)
        tmp = Path(part)
        try:
            run("ffmpeg", ["-nostdin","-v","error","-y","-filter_threads","1","-threads","2","-i",str(source),
                "-map","0:v:0","-an","-vf",f"scale=-2:{h},fps={fps}","-c:v","libx264",
                "-threads","2","-preset",a.preset,"-b:v",f"{bitrate}k","-maxrate",f"{maxrate}k",
                "-bufsize",f"{maxrate}k","-pix_fmt","yuv420p","-movflags","+faststart","-f","mp4",str(tmp)],
                max(120, int(duration*2)))
            length, converted = probe(tmp)
            if not math.isfinite(length) or abs(length-duration)>0.50 or len(converted)!=1 or converted[0]["codec_name"]!="h264":
                raise ValueError("output duration/codec unexpected")
            run("ffmpeg", ["-nostdin","-v","error","-xerror","-threads","2","-i",str(tmp),"-map","0:v:0","-f","null","-"],max(60,int(duration)))
            after=source.lstat()
            if (ss.st_ino,ss.st_size,ss.st_mtime_ns,ss.st_dev)!=(after.st_ino,after.st_size,after.st_mtime_ns,after.st_dev):
                raise ValueError("source changed during compression")
            if os.stat(a.mount).st_dev != ms.st_dev or os.stat(a.root).st_dev != ms.st_dev:
                raise ValueError("archive mount changed before publication")
            with tmp.open("rb") as media:
                digest=hashlib.file_digest(media,"sha256").hexdigest()
                os.fsync(media.fileno())
            tmp.chmod(0o644)
            name=f"{start_ms}-{round(length*1000)}-{digest}.mp4"
            with policy.open("a") as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                check_deadline(a.deadline)
                if os.stat(a.mount).st_dev != ms.st_dev or os.stat(a.root).st_dev != ms.st_dev or cam.stat().st_dev != ms.st_dev:
                    raise ValueError("archive mount changed before publication")
                enforce_budget(a, headroom, ms.st_dev)
                check_deadline(a.deadline)
                tmp.rename(cam / name)
                dirfd = os.open(cam, os.O_RDONLY | os.O_DIRECTORY)
                try:
                    os.fsync(dirfd)
                finally:
                    os.close(dirfd)
            print(json.dumps({"state":"published","camera":a.camera,"start_ms":start_ms,
                              "duration":length,"size":(cam / name).stat().st_size}))
        finally:
            tmp.unlink(missing_ok=True)

if __name__ == "__main__":
    main()

#!/usr/bin/env python3
"""Run one bounded archive pass from a Shinobi MariaDB container.
Site configuration is required in a private JSON file, never in this source.
A pass replays a bounded DB window and uses published clip identities as its
checkpoint. Only this dedicated archive's owned compact copies may expire.
"""
import argparse
from concurrent.futures import FIRST_COMPLETED, ThreadPoolExecutor, wait
import datetime as dt
import fcntl
import json
import os
from pathlib import Path
import re
import signal
import stat
import subprocess
import sys
import time
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

ID = re.compile(r"[A-Za-z0-9_-]{1,64}\Z")
STAMP = "%Y-%m-%d %H:%M:%S"
FILE = re.compile(r"(\d{13})-(\d{1,7})-[0-9a-f]{64}\.mp4\Z")
DB = 'MYSQL_PWD="$MYSQL_PASSWORD" exec mariadb -u "$MYSQL_USER" "$MYSQL_DATABASE" -BN'

def command(args, **kw):
    return subprocess.run(args, capture_output=True, text=True, timeout=kw.pop("timeout", 20), **kw)

PUBLISH_TIMEOUT = 300
DEADLINE_MARGIN = 5
WINDOW_TIME = re.compile(r"(?:[01]\d|2[0-3]):[0-5]\d\Z")


def parse_schedule(config):
    if "schedule" not in config:
        return None
    value = config["schedule"]
    if not isinstance(value, dict) or set(value) != {"timezone", "start", "end"}:
        raise ValueError("schedule requires timezone, start, and end")
    if not all(isinstance(value[k], str) and WINDOW_TIME.fullmatch(value[k]) for k in ("start", "end")):
        raise ValueError("schedule times require HH:MM")
    start, end = (dt.time.fromisoformat(value[k]) for k in ("start", "end"))
    if start == end:
        raise ValueError("schedule must have a daytime pause")
    if not isinstance(value["timezone"], str) or not value["timezone"]:
        raise ValueError("schedule requires an IANA timezone name")
    try:
        zone = ZoneInfo(value["timezone"])
    except ZoneInfoNotFoundError as exc:
        raise ValueError("unknown schedule timezone") from exc
    return zone, start, end


def schedule_window(schedule, now):
    zone, start, end = schedule
    day = now.astimezone(zone).date()
    # A configured overnight window can straddle midnight. Resolve boundary
    # instants in UTC rather than comparing naive wall times across DST folds.
    def boundary(date, wall, fold):
        local = dt.datetime.combine(date, wall, tzinfo=zone).replace(fold=fold)
        absolute = local.astimezone(dt.timezone.utc)
        if absolute.astimezone(zone).replace(tzinfo=None) != local.replace(tzinfo=None):
            return None
        return absolute
    for date in (day, day - dt.timedelta(days=1)):
        finish = date + dt.timedelta(days=int(start > end))
        first, last = boundary(date, start, 0), boundary(finish, end, 1)
        # Fail closed for a DST gap instead of shifting either boundary into
        # a time the operator did not select.
        if first is not None and last is not None and first <= now < last:
            return first, last
    return None


def time_left(deadline):
    return float("inf") if deadline is None else (deadline - dt.datetime.now(dt.timezone.utc)).total_seconds()


def publish_command(args, timeout):
    # subprocess.run(timeout) would only kill Python, possibly leaving ffmpeg
    # running. Own a process group so every descendant stops at our deadline.
    with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                          text=True, start_new_session=True) as proc:
        try:
            stdout, stderr = proc.communicate(timeout=timeout)
        except BaseException:
            try:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            proc.communicate()
            raise
        return subprocess.CompletedProcess(args, proc.returncode, stdout, stderr)


def parse_encoding(config):
    workers = config.get("parallel_workers", 1)
    preset = config.get("preset", "medium")
    if type(workers) is not int or not 1 <= workers <= 3:
        raise ValueError("parallel_workers must be an integer from 1 to 3")
    if preset not in ("medium", "veryfast"):
        raise ValueError("preset must be medium or veryfast")
    return workers, preset


def publish_one(c, deadline, workers, preset, camera, stamp, start, source):
    if time_left(deadline) < PUBLISH_TIMEOUT + DEADLINE_MARGIN:
        return "schedule_closing"
    mounted(c["source_mount"], c["source_uuid"])
    mounted(c["archive_mount"], c["archive_uuid"])
    if time_left(deadline) < PUBLISH_TIMEOUT + DEADLINE_MARGIN:
        return "schedule_closing"
    argv = ["ionice", "-c3", "nice", "-n", "15", sys.executable,
            str(Path(__file__).resolve().with_name("publish-compact-archive.py")),
            "--root", str(c["archive_root"]), "--mount", str(c["archive_mount"]),
            "--mount-id", c["archive_id"], "--camera", camera,
            "--start", start.isoformat(), "--source", str(source),
            "--max-bytes", str(c["max_bytes"]), "--disk-percent", str(c["disk_percent"]),
            "--apply"]
    # Compatible with legacy publishers for the unchanged default settings.
    if workers > 1:
        argv += ["--parallel-workers", str(workers)]
    if preset != "medium":
        argv += ["--preset", preset]
    if deadline is not None:
        argv += ["--deadline", deadline.isoformat()]
    try:
        res = publish_command(argv, timeout=min(PUBLISH_TIMEOUT, time_left(deadline) - DEADLINE_MARGIN))
    except subprocess.TimeoutExpired:
        return "publisher_timeout"
    if res.returncode:
        return "storage_ceiling" if "ceiling reached" in res.stderr else "publisher_failed"
    return "published"


def emit(**fields):
    print(json.dumps(fields, sort_keys=True), flush=True)

def mounted(p, uuid):
    v = command(["findmnt", "-n", "-o", "UUID", "--target", str(p)], check=True)
    if v.stdout.strip() != uuid or not p.is_mount() or p.is_symlink():
        raise RuntimeError("unexpected filesystem at configured mount")
    return p.stat().st_dev

def ordinary(path, device, kind):
    s = path.lstat()
    if s.st_dev != device or not kind(s.st_mode):
        raise RuntimeError("unexpected filesystem entry")
    return s

def selection(c, start, stop):
    def wall(value):
        return value.astimezone(c["tz"]).strftime(STAMP)
    query = f"""
SET time_zone='+00:00';
START TRANSACTION READ ONLY;
SELECT ke,mid,time,end,size
FROM Videos
WHERE time >= '{wall(start)}' AND time < '{wall(stop)}'
  AND ke = '{c["group"]}' AND status IN (1,2) AND ext='mp4'
  AND (saveDir IS NULL OR saveDir='') AND size > 0 AND end > time
ORDER BY time,mid,end LIMIT 20001;
COMMIT;
"""
    res = command(["docker", "exec", "-i", c["db_container"], "sh", "-c", DB], input=query)
    if res.returncode:
        raise RuntimeError("read-only recording discovery failed")
    lines = res.stdout.splitlines()
    if len(lines) > 20000:
        raise RuntimeError("recording discovery exceeds bounded scan")
    seen = {}
    for line in lines:
        group, camera, time_start, time_end, size = line.split("\t")
        if group != c["group"] or camera not in c["cameras"]:
            continue
        s, e = (dt.datetime.strptime(x, STAMP).replace(tzinfo=c["tz"]) for x in (time_start, time_end))
        if e > stop or not 1 <= (e - s).total_seconds() <= 7200:
            continue
        stamp_ms = int(s.timestamp()) * 1000
        key = (camera, stamp_ms)
        value = (camera, stamp_ms, s, int(size))
        if key in seen and seen[key] != value:
            raise RuntimeError("conflicting recording identity in Shinobi")
        seen[key] = value
    return seen.values()

def existing(parent, stamp, device):
    try:
        ordinary(parent.parent, device, stat.S_ISDIR)
        ordinary(parent, device, stat.S_ISDIR)
    except FileNotFoundError:
        return False
    matches = list(parent.glob(f"{stamp}-*.mp4"))
    if not matches:
        return False
    if len(matches) != 1 or not (m := FILE.fullmatch(matches[0].name)) or not 1000 <= int(m[2]) <= 7200000 or ordinary(matches[0], device, stat.S_ISREG).st_size <= 0:
        raise RuntimeError("invalid or duplicate published file")
    return True

def retire(c, device, now, deadline=None):
    days = c.get("expire_days", 0)
    if not days:
        return 0
    if not isinstance(days, int) or not 14 <= days <= 90:
        raise ValueError("expired archive retention is outside allowed range")
    # The site operator provisions a new privately owned directory with this
    # marker specifically for this scanner. Never retire from a test root or
    # a shared Favorites/evidence tree configured as a reader.
    ownership = c["archive_root"] / ".compact-retirement-owner"
    ordinary(ownership, device, stat.S_ISREG)
    if ownership.read_text(encoding="utf-8").strip() != c["archive_id"]:
        raise RuntimeError("automatic retirement not enabled for this archive")
    cutoff = now - dt.timedelta(days=days)
    cutoff_ms = int(cutoff.timestamp() * 1000)
    count = 0
    lockpath = c["archive_root"] / ".compact-publish.lock"
    with lockpath.open("a") as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        for day in sorted(c["archive_root"].iterdir()):
            if not re.fullmatch(r"\d{4}-\d{2}-\d{2}", day.name) or day.name > cutoff.date().isoformat():
                continue
            ordinary(day, device, stat.S_ISDIR)
            for cam in day.iterdir():
                if cam.name not in c["cameras"]:
                    continue
                ordinary(cam, device, stat.S_ISDIR)
                for f in cam.iterdir():
                    m = FILE.fullmatch(f.name)
                    if not m:
                        continue
                    start, length = map(int, m.groups())
                    if not 1000 <= length <= 7200000 or start + length >= cutoff_ms:
                        continue
                    if dt.datetime.fromtimestamp(start / 1000, dt.timezone.utc).date().isoformat() != day.name:
                        continue
                    st = ordinary(f, device, stat.S_ISREG)
                    if st.st_uid != os.getuid() or st.st_nlink != 1:
                        continue
                    if time_left(deadline) <= DEADLINE_MARGIN:
                        return count
                    f.unlink()
                    count += 1
                    if count >= 1024:
                        return count
    return count

def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument("config", type=Path)
    p.add_argument("--from-time", type=dt.datetime.fromisoformat)
    p.add_argument("--until-time", type=dt.datetime.fromisoformat)
    p.add_argument("--limit", type=int)
    p.add_argument("--apply", action="store_true")
    a = p.parse_args()
    c = json.loads(a.config.read_text(encoding="utf-8"))
    schedule = parse_schedule(c)
    workers, preset = parse_encoding(c)
    now = dt.datetime.now(dt.timezone.utc)
    window = schedule_window(schedule, now) if schedule else None
    if a.apply and schedule and window is None:
        emit(state="outside_schedule")
        return 0
    deadline = window[1] if a.apply and window else None
    if time_left(deadline) < PUBLISH_TIMEOUT + DEADLINE_MARGIN:
        emit(state="schedule_closing")
        return 0
    if not all(ID.fullmatch(str(v)) for v in [c["group"], c["db_container"], *c["cameras"]]) or not c["cameras"]:
        p.error("invalid recording selector")
    for field in ("source_mount", "source_root", "archive_mount", "archive_root"):
        c[field] = Path(c[field])
        if not c[field].is_absolute() or c[field].resolve(strict=True) != c[field]:
            p.error("all roots must be canonical, existing absolute paths")
    c["tz"] = dt.timezone(dt.timedelta(minutes=int(c["filename_timezone_minutes"])))
    source_dev = mounted(c["source_mount"], c["source_uuid"])
    archive_dev = mounted(c["archive_mount"], c["archive_uuid"])
    if source_dev == archive_dev or not c["source_root"].is_relative_to(c["source_mount"]) or not c["archive_root"].is_relative_to(c["archive_mount"]) or c["archive_root"] == c["archive_mount"]:
        p.error("source and archive must be on separate pinned disks")
    ordinary(c["source_root"], source_dev, stat.S_ISDIR)
    ordinary(c["archive_root"], archive_dev, stat.S_ISDIR)
    marker = c["archive_root"] / ".compact-archive-id"
    ordinary(marker, archive_dev, stat.S_ISREG)
    if marker.read_text(encoding="utf-8").strip() != c["archive_id"]:
        raise RuntimeError("archive identity does not match")
    start = a.from_time or now - dt.timedelta(hours=c["lookback_hours"])
    stop = a.until_time or now - dt.timedelta(hours=c["delay_hours"])
    maximum = a.limit if a.limit is not None else c["batch"]
    if start.tzinfo is None or stop.tzinfo is None or not 0 < (stop - start).total_seconds() <= 7*86400 or stop > now - dt.timedelta(minutes=46) or not 1 <= maximum <= 80:
        p.error("scan window or batch is outside operating bounds")
    with (c["archive_root"] / ".compact-scan.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            emit(state="busy")
            return 0
        if time_left(deadline) < PUBLISH_TIMEOUT + DEADLINE_MARGIN:
            emit(state="schedule_closing")
            return 0
        rows = list(selection(c, start, stop))
        if a.apply and rows and not a.from_time and not a.until_time and c.get('expire_days') and time_left(deadline) > PUBLISH_TIMEOUT + DEADLINE_MARGIN:
            mounted(c["archive_mount"], c["archive_uuid"])
            emit(state='retired', count=retire(c, archive_dev, now, deadline))
        done = skipped = unavailable = pending = failed = attempted = 0
        closing, full = False, False
        cutoff = time.monotonic() + 42*60
        # One existing lock outside the pool limits the whole archive to this
        # scan. At most N calls are submitted, so no stale daytime backlog.
        inflight = {}
        with ThreadPoolExecutor(max_workers=workers) as pool:
            def harvest(draining=False):
                nonlocal done, pending, failed, closing, full
                while inflight and (draining or len(inflight) >= workers):
                    finished, _ = wait(inflight, return_when=FIRST_COMPLETED)
                    for future in finished:
                        parent, stamp = inflight.pop(future)
                        state = future.result()
                        if state == "schedule_closing":
                            closing = True
                            pending += 1
                        elif state != "published":
                            # Do not log the private command, source path, or SQL.
                            emit(state=state, stamp=stamp, done=done, selected=len(rows))
                            full |= state == "storage_ceiling"
                            failed += 1
                        else:
                            if not existing(parent, stamp, archive_dev):
                                raise RuntimeError("publisher returned without a compact artifact")
                            emit(state="published", stamp=stamp)
                            done += 1
            for camera, stamp, s, size in rows:
                harvest()
                parent = c["archive_root"] / s.astimezone(dt.timezone.utc).date().isoformat() / camera
                if existing(parent, stamp, archive_dev):
                    skipped += 1
                    continue
                if time_left(deadline) < PUBLISH_TIMEOUT + DEADLINE_MARGIN:
                    closing = True
                if closing or full or attempted >= maximum or time.monotonic() >= cutoff:
                    pending += 1
                    continue
                source = c["source_root"] / c["group"] / camera / (s.strftime("%Y-%m-%dT%H-%M-%S") + ".mp4")
                try:
                    ordinary(source.parent.parent, source_dev, stat.S_ISDIR)
                    ordinary(source.parent, source_dev, stat.S_ISDIR)
                    st = ordinary(source, source_dev, stat.S_ISREG)
                except FileNotFoundError:
                    unavailable += 1
                    continue
                if st.st_size != size or time.time() - st.st_mtime < 2700:
                    unavailable += 1
                    continue
                attempted += 1
                if a.apply:
                    future = pool.submit(publish_one, c, deadline, workers, preset, camera, stamp, s, source)
                    inflight[future] = (parent, stamp)
                else:
                    done += 1
            harvest(draining=True)
        if full:
            return 1
        emit(state="complete" if a.apply else "dry_run", selected=len(rows), published=done if a.apply else 0,
             candidates=done if not a.apply else 0, already_present=skipped, unavailable=unavailable, failed=failed, pending=pending, schedule_closing=closing)
        return 2 if not rows or unavailable or failed else 0

if __name__ == "__main__":
    try:
        sys.exit(main())
    except (OSError, RuntimeError, ValueError, KeyError, subprocess.SubprocessError) as exc:
        emit(state="scan_failed", reason=type(exc).__name__)
        sys.exit(1)

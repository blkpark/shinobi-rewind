import contextlib
import datetime as dt
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

TOOLS = Path(__file__).resolve().parent.parent / "tools"


def load(name):
    spec = importlib.util.spec_from_file_location(name, TOOLS / f"{name}.py")
    obj = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(obj)
    return obj


def utc(text):
    return dt.datetime.fromisoformat(text).astimezone(dt.timezone.utc)


s = load("scan-compact-archive")
p = load("publish-compact-archive")


class ScheduleTests(unittest.TestCase):
    def config(self, start="01:00", end="07:00", zone="Asia/Seoul"):
        return {"schedule": {"timezone": zone, "start": start, "end": end}}

    def test_seoul_window_boundary(self):
        f = s.parse_schedule(self.config())
        begin, end = utc("2026-11-28T01:00:00+09:00"), utc("2026-11-28T07:00:00+09:00")
        self.assertIsNone(s.schedule_window(f, begin - dt.timedelta(seconds=1)))
        self.assertEqual(s.schedule_window(f, begin), (begin, end))
        self.assertEqual(s.schedule_window(f, end - dt.timedelta(microseconds=1)), (begin, end))
        self.assertIsNone(s.schedule_window(f, end))
        self.assertIsNone(s.schedule_window(f, utc("2026-11-28T15:00:00+09:00")))

    def test_cross_midnight_and_distinct_timezone(self):
        f = s.parse_schedule(self.config("23:00", "03:00", "UTC"))
        self.assertEqual(s.schedule_window(f, utc("2026-11-28T01:00:00+00:00")),
                         (utc("2026-11-27T23:00:00+00:00"), utc("2026-11-28T03:00:00+00:00")))
        self.assertIsNone(s.schedule_window(f, utc("2026-11-28T03:00:00+00:00")))

    def test_dst_ambiguity_and_gap(self):
        f = s.parse_schedule(self.config("00:30", "01:30", "America/New_York"))
        self.assertEqual(s.schedule_window(f, utc("2026-11-01T06:15:00+00:00"))[1],
                         utc("2026-11-01T06:30:00+00:00"))
        g = s.parse_schedule(self.config("02:30", "05:00", "America/New_York"))
        self.assertIsNone(s.schedule_window(g, utc("2026-03-08T08:00:00+00:00")))

    def test_invalid_config_fails_closed(self):
        for cfg in (self.config("01:00", "01:00"), self.config("1:00"),
                    self.config(end="24:00"), self.config(zone="No_such_place"),
                    {"schedule": {}}, {"schedule": None}):
            with self.subTest(cfg=cfg), self.assertRaises(ValueError):
                s.parse_schedule(cfg)
        self.assertIsNone(s.parse_schedule({}))

    def test_daytime_apply_exits_before_disk_db_or_lock(self):
        actual = utc("2026-11-28T15:42:00+09:00")
        with tempfile.TemporaryDirectory() as tmp:
            cfg = Path(tmp) / "config.json"
            cfg.write_text(json.dumps(self.config()))
            stdout = io.StringIO()
            class FakeDatetime(dt.datetime):
                @classmethod
                def now(cls, tz):
                    return actual
            with patch.object(s.dt, "datetime", FakeDatetime), patch.object(sys, "argv", ["scan", str(cfg), "--apply"]), \
                 patch.object(s, "mounted", side_effect=AssertionError("unexpected disk")), \
                 patch.object(s, "selection", side_effect=AssertionError("unexpected DB")), contextlib.redirect_stdout(stdout):
                self.assertEqual(s.main(), 0)
            self.assertEqual(json.loads(stdout.getvalue()), {"state": "outside_schedule"})

    def test_publisher_budget_rechecked_after_mounts(self):
        start = utc("2026-11-28T01:00:00+09:00")
        end = utc("2026-11-28T07:00:00+09:00")
        cfg = {"source_mount": "original", "source_uuid": "x", "archive_mount": "compact", "archive_uuid": "y"}
        with patch.object(s, "time_left", side_effect=[306, 304]), patch.object(s, "mounted") as mounts, \
             patch.object(s, "publish_command", side_effect=AssertionError("unexpected encoding")):
            self.assertEqual(s.publish_one(cfg, end, 2, "veryfast", "demo", 1, start, Path("clip")), "schedule_closing")
        self.assertEqual(mounts.call_count, 2)

    def test_timezone_aware_publisher_deadline(self):
        with self.assertRaisesRegex(RuntimeError, "deadline"):
            p.check_deadline(utc("2001-01-01T00:00:00+00:00"))

    def test_timeout_kills_encoder_process_group(self):
        with self.assertRaises(subprocess.TimeoutExpired):
            s.publish_command([sys.executable, "-c",
                "import subprocess,sys,time; subprocess.Popen([sys.executable,'-c','import time; time.sleep(45)']); time.sleep(45)"], .1)

    def test_scan_limits_parallel_work_and_accounts_for_publishes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp).resolve()
            original, compact = root / "original", root / "compact"
            recordings, archive = original / "videos", compact / "archive"
            folder = recordings / "group" / "demo"
            folder.mkdir(parents=True)
            archive.mkdir(parents=True)
            (archive / ".compact-archive-id").write_text("test-id")
            start = utc("2026-11-27T14:00:00+00:00")
            rows = []
            for n in range(7):
                at = start + dt.timedelta(minutes=n)
                source = folder / (at.strftime("%Y-%m-%dT%H-%M-%S") + ".mp4")
                source.write_bytes(b"test")
                ago = time.time() - 5000
                os.utime(source, (ago, ago))
                rows.append(("demo", int(at.timestamp()) * 1000, at, 4))
            v = {"group": "group", "db_container": "db", "cameras": ["demo"],
                 "source_mount": str(original), "source_root": str(recordings),
                 "archive_mount": str(compact), "archive_root": str(archive),
                 "filename_timezone_minutes": 0, "source_uuid": "x", "archive_uuid": "y",
                 "archive_id": "test-id", "lookback_hours": 144, "delay_hours": 84,
                 "batch": 5, "parallel_workers": 3, "preset": "veryfast"}
            cfg = root / "config.json"
            cfg.write_text(json.dumps(v))
            gate = threading.Barrier(3, timeout=1)
            lock = threading.Lock()
            seen, published = [], set()
            active = peak = 0

            def fake_publish(_c, _deadline, workers, preset, _camera, stamp, _at, _source):
                nonlocal active, peak
                self.assertEqual((workers, preset), (3, "veryfast"))
                with lock:
                    active += 1
                    peak = max(peak, active)
                    seen.append(stamp)
                    first_group = len(seen) <= 3
                if first_group:
                    gate.wait()
                with lock:
                    active -= 1
                    published.add(stamp)
                return "published"

            stdout = io.StringIO()
            def ordinary_no_mount(path, device, kind):
                st = path.lstat()
                assert kind(st.st_mode)
                return st
            with patch.object(sys, "argv", ["scan", str(cfg), "--apply"]), \
                 patch.object(s, "mounted", side_effect=lambda _, uuid: 1 if uuid == "x" else 2), \
                 patch.object(s, "ordinary", side_effect=ordinary_no_mount), \
                 patch.object(s, "selection", return_value=rows), \
                 patch.object(s, "publish_one", side_effect=fake_publish), \
                 patch.object(s, "existing", side_effect=lambda _, stamp, __: stamp in published), \
                 contextlib.redirect_stdout(stdout):
                self.assertEqual(s.main(), 0)
            result = json.loads(stdout.getvalue().splitlines()[-1])
            self.assertEqual((len(seen), peak, result["selected"], result["published"], result["pending"]),
                             (5, 3, 7, 5, 2))

    def test_configured_parallel_limits(self):
        self.assertEqual(s.parse_encoding({}), (1, "medium"))
        self.assertEqual(s.parse_encoding({"parallel_workers": 3, "preset": "veryfast"}), (3, "veryfast"))
        for cfg in ({"parallel_workers": False}, {"parallel_workers": 4}, {"preset": "faster"}):
            with self.assertRaises(ValueError):
                s.parse_encoding(cfg)


if __name__ == "__main__":
    unittest.main()

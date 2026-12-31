import importlib.util
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import time
import unittest

SCRIPT = Path(__file__).resolve().parent.parent / "tools" / "index-recording-motion.py"
SPEC = importlib.util.spec_from_file_location("motion", SCRIPT)
motion = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(motion)

WIDTH, HEIGHT = 96, 54
P = {**motion.DEFAULTS, "width": WIDTH, "height": HEIGHT}

def image(level=35, x=None, y=16, w=16, h=15):
    pixels = bytearray([level] * WIDTH * HEIGHT)
    if x is not None:
        for line in range(y, y + h):
            pixels[line * WIDTH + x:line * WIDTH + x + w] = bytes([200] * w)
    return bytes(pixels)


class IndexTests(unittest.TestCase):
    def test_global_light_and_small_change_rejected(self):
        for frames in ([image(v) for v in (30, 60, 95, 125, 155)],
                       [image(x=x, w=2, h=2) for x in (4, 8, 12, 16, 20)]):
            self.assertEqual(motion.motion_events(frames, P, 1000, 3500), [])

    def test_contiguous_motion_and_region_mask(self):
        frames = [image(x=x) for x in (10, 15, 20, 25, 30, 30, 30)]
        self.assertEqual(motion.motion_events(frames, P, 1000, 4500), [{"atMs": 1500, "endMs": 3000}])
        outside = {**P, "regions": [[0.6, 0, 0.4, 1]]}
        self.assertEqual(motion.motion_events(frames, outside, 1000, 4500), [])
        self.assertEqual(motion.motion_events(frames[:2], P, 1000, 2000), [])

    def test_configuration_bounds(self):
        self.assertEqual(motion.parameters({"defaults": {"fps": 3}, "cameras": {"one": {"fps": 1}}}, "one")["fps"], 1)
        for settings in ({"fps": 8}, {"area_fraction": float("nan")}, {"regions": [[.5, 0, .9, .5]]}, {"pixel_delta": 0}):
            with self.assertRaises(ValueError):
                motion.parameters({"defaults": settings}, "one")

    @unittest.skipUnless(shutil.which("ffmpeg") and shutil.which("ffprobe"), "ffmpeg is unavailable")
    def test_cli_closed_mp4_and_atomic_utc_index(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory).resolve()
            out = root / "events"
            out.mkdir()
            clip = root / "source.mp4"
            # Persistent motion after global light warming, then a quiet tail.
            frames = [image(30), image(65), image(100), image(100), *[image(100, x) for x in (10, 15, 20, 25, 30, 30, 30)]]
            subprocess.run(["ffmpeg", "-nostdin", "-v", "error", "-f", "rawvideo", "-pixel_format", "gray",
                "-video_size", f"{WIDTH}x{HEIGHT}", "-framerate", "2", "-i", "pipe:0",
                "-threads", "1", "-c:v", "libx264", "-pix_fmt", "yuv420p", str(clip)],
                input=b"".join(frames), check=True)
            old = time.time() - 4000
            os.utime(clip, (old, old))
            source_before = clip.read_bytes()
            config = root / "config.json"
            config.write_text(json.dumps({"defaults": {"width": WIDTH, "height": HEIGHT}}))
            cmd = ["python3", str(SCRIPT), "--root", str(out), "--camera", "demo", "--start",
                   "2026-02-02T08:59:58+09:00", "--source", str(clip), "--config", str(config)]
            result = subprocess.run(cmd, capture_output=True, text=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(json.loads(result.stdout)["state"], "dry_run")
            self.assertFalse(list(out.iterdir()))
            result = subprocess.run([*cmd, "--apply"], capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(result.stdout)["state"], "published")
            entries = list(out.glob("*/*/*.json"))
            self.assertEqual(len(entries), 1)
            self.assertEqual(entries[0].parent.parent.name, "2026-02-01")
            data = json.loads(entries[0].read_text())
            self.assertEqual(data["version"], 1)
            self.assertEqual(data["endMs"] - data["startMs"], 5500)
            self.assertEqual(data["events"], [{"atMs": data["startMs"]+2000, "endMs": data["startMs"]+4000}])
            self.assertEqual(clip.read_bytes(), source_before)
            result = subprocess.run([*cmd, "--apply"], capture_output=True, text=True, check=True)
            self.assertEqual(json.loads(result.stdout)["state"], "already_present")
            config.write_text(json.dumps({"defaults": {"width": WIDTH, "height": HEIGHT},
                                          "cameras": {"quiet":{"regions":[[.7, 0, .3, 1]]}}}))
            quiet = [("quiet" if x == "demo" else x) for x in cmd]
            subprocess.run([*quiet, "--apply"], capture_output=True, text=True, check=True)
            empty = next(out.glob("*/quiet/*.json"))
            self.assertEqual(json.loads(empty.read_text())["events"], [])


if __name__ == "__main__":
    unittest.main()

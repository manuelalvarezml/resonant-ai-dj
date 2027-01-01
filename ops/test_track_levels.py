"""Dependency-free cache tests plus an FFmpeg check on generated tones."""
import base64
import hashlib
import shutil
import subprocess
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from deploy.serverless.mix import track_levels as levels


def frame(t, momentary, short):
    return (f"[Parsed_ebur128_1 @ 0xab] t: {t:8f} TARGET:-23 LUFS    M:{momentary:6} "
            f"S:{short:6} I: -16.0 LUFS LRA:   0.0 LU\n").encode()


class TrackLevels(unittest.TestCase):
    def test_distinguish_warmup_silence_and_two_windows(self):
        log = b"".join(frame(i / 10 - .000023, "-13.6", "-20.3") for i in range(1, 31))
        log += frame(3.099977, "-inf", "-120.7") + b"Summary:"
        data = base64.b64decode(levels.parse_levels(log, 3.17))
        self.assertEqual(data, bytes(6) + bytes([173, 0]) * 26 + bytes([173, 159, 0, 0]))

    def test_reject_missing_shifted_partial_and_truncated_readings(self):
        good = frame(.1, "-20", "-20")
        for log in (b"Summary:", good, good + good + b"Summary:", frame(.2, "-inf", "0") + b"Summary:"):
            with self.assertRaises(ValueError):
                levels.parse_levels(log, .2)
        with self.assertRaises(ValueError):
            levels.parse_levels(good + b"Summary:", 120)

    @patch.object(levels, "measure", return_value="AAE=")
    def test_reuse_is_exact_and_does_not_modify_the_source_or_job(self, measure):
        store = Mock()
        store.get_item.return_value = {}
        row = {"sha256": "a" * 64, "duration_s": .1}
        jobs = [{"owner": "a"}, {"owner": "a", "libraryId": "default"}, {"owner": "b"}]
        for job in jobs:
            frames = levels.prepare(store, "state", job, row, "path", time.monotonic() + 10)
            self.assertEqual(frames, bytes([0, 1]))
        writes = store.put_item.call_args_list
        self.assertEqual([w.kwargs["Item"]["pk"]["S"] for w in writes], [
            f"LEVELS#1#{scope}#{row['sha256']}" for scope in ("a#personal", "a#default", "b#personal")
        ])
        self.assertEqual(writes[0].kwargs["ConditionExpression"], "attribute_not_exists(pk)")
        self.assertEqual(writes[0].kwargs["Item"]["frames"], {"S": "AAE="})
        store.get_item.return_value = {"Item": writes[0].kwargs["Item"]}
        self.assertEqual(levels.prepare(store, "state", jobs[0], row, "path", 0), bytes([0, 1]))
        for item in ({"pk": {}}, {"frames": {"S": "@@@"}}, {"frames": {"S": "AA=="}}):
            store.get_item.return_value = {"Item": item}
            self.assertIsNone(levels.prepare(store, "state", jobs[0], row, "path", time.monotonic() + 10))
        store.get_item.return_value = {"Item": writes[0].kwargs["Item"]}
        self.assertIsNone(levels.prepare(store, "state", jobs[0], dict(row, duration_s=10),
                                         "path", time.monotonic() + 10))
        self.assertEqual(measure.call_count, 3)
        self.assertEqual(store.put_item.call_count, 3)

    @patch.object(levels, "measure", return_value="AAE=")
    def test_cache_failure_keeps_measured_frames(self, measure):
        store = Mock()
        store.get_item.return_value = {}
        store.put_item.side_effect = RuntimeError
        frames = levels.prepare(store, "state", {"owner": "a"}, {"sha256": "b" * 64, "duration_s": .1},
                                "path", time.monotonic() + 10)
        self.assertEqual(frames, bytes([0, 1]))

    @patch.object(levels, "measure", side_effect=TimeoutError)
    def test_meter_failure_or_expired_budget_never_blocks_or_writes(self, measure):
        store = Mock()
        store.get_item.return_value = {}
        args = (store, "state", {"owner": "a"}, {"sha256": "b" * 64, "duration_s": 120}, "path")
        levels.prepare(*args, 0)
        store.get_item.assert_called_once()
        measure.assert_not_called()
        levels.prepare(*args, time.monotonic() + 5)
        store.get_item.side_effect = RuntimeError
        levels.prepare(*args, time.monotonic() + 5)
        measure.assert_called_once()
        store.put_item.assert_not_called()

    @unittest.skipUnless(shutil.which("ffmpeg"), "Requires an FFmpeg build with MP3 support")
    def test_real_mp3_step_and_silence(self):
        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "tone.mp3"
            subprocess.run([
                "ffmpeg", "-nostdin", "-loglevel", "error", "-f", "lavfi", "-i",
                "sine=f=1000:d=13", "-af",
                "volume='if(lt(t,4),0.25,if(lt(t,8),1,0))':eval=frame", "-ac", "2", str(path)
            ], check=True)
            before = hashlib.sha256(path.read_bytes()).digest()
            data = base64.b64decode(levels.measure(path, 13, 10))
            self.assertEqual(hashlib.sha256(path.read_bytes()).digest(), before)
            self.assertEqual(len(data), 260)
            m, s = data[::2], data[1::2]
            self.assertAlmostEqual((m[49] - m[39]) / 2, 12, delta=.5)
            self.assertGreater(m[49], s[49])
            self.assertAlmostEqual((s[79] - s[39]) / 2, 12, delta=.5)
            self.assertTrue({m[-1], s[-1]} <= {0, 255})

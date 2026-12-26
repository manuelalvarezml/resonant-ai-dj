"""CI exercises the dependency-free planner without importing the analysis CLI."""

import importlib.util
from pathlib import Path
import unittest

spec = importlib.util.spec_from_file_location(
    "section_mix",
    Path(__file__).parents[1] / "src/dj_collection_set_builder/section_mix.py",
)
engine = importlib.util.module_from_spec(spec)
spec.loader.exec_module(engine)


def track(n, bpm, bars=128):
    bar = 240 / bpm
    return dict(
        id=n,
        bpm=bpm,
        duration_s=bar * bars,
        key={"camelot": "4A"},
        beats_s=[i * bar / 4 for i in range(bars * 4)],
        downbeats_s=[i * bar / 2 for i in range(bars * 2)],
        sections=[
            {"start": 0, "label": "intro"},
            {"start": (bars - 40) * bar, "label": "inst"},
        ],
        loudness={"integrated_lufs": -10},
    )


class SectionMix(unittest.TestCase):
    def test_surplus_half_bar_detections_and_compatible_run(self):
        rows = [
            track(i, b)
            for i, b in enumerate([135, 125, 138, 128, 129, 130, 130, 132, 136, 130])
        ]
        plan = engine.compile_sections(rows)["plan"]
        self.assertEqual([s["track_id"] for s in plan["segments"]], list(range(10)))
        self.assertEqual(len(plan["transitions"]), 9)
        for j in plan["transitions"]:
            self.assertEqual(j["style"], "section_eq_v1")
            self.assertEqual(j["duration_bars"], 32)
            self.assertAlmostEqual(j["swap_s"], 16 * 240 / 130)
            self.assertAlmostEqual(j["hold_s"], 28 * 240 / 130)
        for s in plan["segments"]:
            self.assertLessEqual(abs(s["target_bpm"] / s["source_bpm"] - 1), 0.07)
            self.assertEqual(s["gain_db"], -6)

    def test_tempo_or_phase_failure_has_a_full_overlap(self):
        for second in [
            track(2, 90),
            dict(track(2, 130), downbeats_s=[]),
            dict(track(2, 130), beats_s=[0.17 + i * 60 / 130 for i in range(512)]),
        ]:
            result = engine.compile_sections([track(1, 130), second])
            join = result["plan"]["transitions"][0]
            self.assertEqual(join["style"], "section_free_v1")
            self.assertEqual(join["duration_bars"], 16)
            self.assertGreaterEqual(
                join["overlap_s"] * min(130, second["bpm"]) / 240, 16
            )
            self.assertTrue(result["warnings"])

    def test_hour_cap_keeps_members_and_order(self):
        rows = [track(i, 124, 400) for i in range(10)]
        result = engine.compile_sections(rows)
        self.assertLessEqual(result["duration_s"], 3600)
        self.assertEqual(
            [t["track_id"] for t in result["plan"]["segments"]], list(range(10))
        )

    def test_duplicate_track_rejected(self):
        with self.assertRaises(ValueError):
            engine.compile_sections([track(1, 120)] * 2)

    def test_prefers_longest_valid_phrase_with_eight_bar_floor(self):
        for bars, expected in [(128, 32), (60, 16), (28, 8)]:
            rows = [track(i, 120, bars) for i in range(2)]
            rows[0]["sections"] = [
                {"start": (bars - expected - 1) * 2, "label": "outro"}
            ]
            join = engine.compile_sections(rows)["plan"]["transitions"][0]
            self.assertEqual(join["style"], "section_eq_v1")
            self.assertEqual(join["duration_bars"], expected)
            self.assertEqual(join["overlap_s"], expected * 2)
        with self.assertRaisesRegex(ValueError, "eight-bar"):
            engine.compile_sections([track(i, 120, 8) for i in range(2)])

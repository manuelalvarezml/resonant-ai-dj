"""CI exercises the dependency-free planner without importing the analysis CLI."""

import importlib.util
import unittest
from pathlib import Path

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

    def test_bridge_track_connects_incompatible_ends_and_preserves_a_good_order(self):
        rows = [track(i, bpm) for i, bpm in enumerate([100, 112, 125])]
        result = engine.compile_sections(rows)
        plan = result["plan"]
        self.assertFalse(result["warnings"])
        self.assertEqual([s["track_id"] for s in plan["segments"]], [0, 1, 2])
        a, bridge, b = plan["segments"]
        ramp = bridge["tempo_ramp"]
        head, tail = plan["transitions"]
        self.assertEqual(a["target_bpm"], bridge["target_bpm"])
        self.assertEqual(ramp["target_bpm"], b["target_bpm"])
        self.assertLess(a["target_bpm"], b["target_bpm"])
        self.assertGreater(
            ramp["start_s"],
            bridge["start_s"] + head["overlap_s"] * engine.speed(bridge),
        )
        self.assertLess(
            ramp["end_s"], bridge["end_s"] - tail["overlap_s"] * engine.speed(ramp)
        )
        self.assertTrue(all(t["style"] == "section_eq_v1" for t in (head, tail)))

        # The same selections in a broken order should be repaired, without
        # mutating the playlist or changing the already good path on a retry.
        broken = [rows[0], rows[2], rows[1]]
        fixed = engine.compile_sections(broken)
        self.assertEqual(fixed["key"], result["key"])
        self.assertEqual([r["id"] for r in broken], [0, 2, 1])
        self.assertIn("order adjusted", fixed["warnings"][0])
        self.assertEqual(fixed, engine.compile_sections(broken))

    def test_local_fit_recovers_phase_without_changing_evidence(self):
        from copy import deepcopy

        a, b = track(1, 120), track(2, 120)
        # Outside the first eight bars the incoming performance speeds up.
        b["beats_s"] = [
            k * 60 / 117 if k < 32 else 32 * 60 / 117 + (k - 32) * 0.5
            for k in range(512)
        ]
        b["downbeats_s"] = b["beats_s"][::4]
        b["sections"] = [dict(start=0, label="intro")]
        before = deepcopy(b)
        result = engine.compile_sections([a, b])
        (transition,) = result["plan"]["transitions"]
        self.assertEqual(transition["style"], "section_eq_v1")
        self.assertTrue(transition["local_grid"])
        self.assertLessEqual(transition["drift_p95_s"], 0.06)
        self.assertLessEqual(transition["drift_max_s"], 0.125)
        self.assertEqual(b, before)

    def test_short_track_can_move_to_the_edge_to_avoid_an_abrupt_ramp(self):
        rows = [track(1, 100), track(2, 112, 17), track(3, 125)]
        plan = engine.compile_sections(rows)["plan"]
        self.assertNotEqual(plan["segments"][1]["track_id"], 2)
        self.assertEqual({s["track_id"] for s in plan["segments"]}, {1, 2, 3})

    def test_failed_sync_limits_exposed_rhythms_to_one_bar(self):
        for second in [
            track(2, 90),
            dict(track(2, 130), downbeats_s=[]),
            dict(track(2, 130), beats_s=[0.17 + i * 60 / 130 for i in range(512)]),
        ]:
            result = engine.compile_sections([track(1, 130), second])
            join = result["plan"]["transitions"][0]
            self.assertEqual(join["style"], "section_free_v1")
            self.assertEqual(join["duration_bars"], 16)
            targets = [s["target_bpm"] for s in result["plan"]["segments"]]
            self.assertGreaterEqual(join["overlap_s"] * min(targets) / 240, 16)
            self.assertAlmostEqual(
                join["exit_s"] - join["entry_s"], join["overlap_s"] / 16
            )
            self.assertEqual(
                join["reason"], "tempo" if second["bpm"] == 90 else "phase"
            )
            self.assertEqual(targets[0] == targets[1], second["bpm"] == 130)
            self.assertTrue(result["warnings"])

    def test_minimize_large_unavoidable_tempo_jumps(self):
        rows = [track(i, bpm) for i, bpm in enumerate((80, 180, 120))]
        result = engine.compile_sections(rows)
        self.assertEqual(result["plan"]["segments"][1]["track_id"], 2)
        self.assertEqual(
            [j["reason"] for j in result["plan"]["transitions"]], ["tempo", "tempo"]
        )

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

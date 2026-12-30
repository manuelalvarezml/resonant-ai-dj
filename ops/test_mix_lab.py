"""Exercise the same dependency-free planner used in the private worker."""

from copy import deepcopy
from importlib import import_module
from pathlib import Path
import sys
from types import ModuleType
import unittest

from test_section_mix import track

pkg = ModuleType("lab_tools")
pkg.__path__ = [str(Path(__file__).parents[1] / "src/dj_collection_set_builder")]
sys.modules[pkg.__name__] = pkg
compile_lab = import_module("lab_tools.mix_lab").compile_lab
compile_graph = import_module("lab_tools.section_graph").compile_graph


class MixLab(unittest.TestCase):
    def test_three_styles_share_cues_and_short_context(self):
        rows = [track("a", 124), track("b", 126)]
        before = deepcopy(rows)
        reason, previews = compile_lab(rows)
        self.assertEqual(reason, "space")
        self.assertEqual(rows, before)
        plans = [p["plan"] for p in previews]
        self.assertEqual([p["technique"] for p in plans], ["layer", "swap", "fade"])
        graphs = set()
        for plan in plans:
            self.assertEqual(plan["segments"], plans[0]["segments"])
            self.assertEqual([s["track_id"] for s in plan["segments"]], ["a", "b"])
            join, = plan["transitions"]
            self.assertAlmostEqual(plan["estimated_duration_s"], 10 + join["overlap_s"], places=4)
            graphs.add(compile_graph(Path("."), plan)[1])
        self.assertEqual(len(graphs), 3)

    def test_rank_changes_with_phase_tempo_key_and_section_density(self):
        a, b = track("a", 120), track("b", 120)
        for other, expected, first in [
            (track("b", 80), "tempo", "dip"),
            (dict(b, downbeats_s=[]), "phase", "fade"),
            (dict(b, key={"camelot": "9B"}), "key", "fade"),
        ]:
            reason, variants = compile_lab([a, other])
            self.assertEqual(reason, expected)
            self.assertEqual(variants[0]["plan"]["technique"], first)
            if expected != "key":
                for v in variants:
                    join, = v["plan"]["transitions"]
                    self.assertEqual(join["style"], "section_free_v1")
                    self.assertEqual(join["duration_bars"], 8)
                    self.assertLessEqual(join["exit_s"] - join["entry_s"], join["overlap_s"] / 8)
        a["sections"][1]["label"] = "verse"
        self.assertEqual(compile_lab([a, b])[0], "grid")
        b["sections"][0]["label"] = "chorus"
        reason, previews = compile_lab([a, b])
        self.assertEqual(reason, "dense")
        self.assertEqual(previews[0]["plan"]["technique"], "cut")

    def test_exactly_two_distinct_tracks(self):
        a = track("a", 120)
        for inputs in [[a], [a, a], [a, track("b", 120), track("c", 120)]]:
            with self.assertRaises(ValueError):
                compile_lab(inputs)

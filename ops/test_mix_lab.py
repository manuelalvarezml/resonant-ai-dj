"""Exercise the same dependency-free planner used in the private worker."""

import sys
import unittest
from copy import deepcopy
from importlib import import_module
from pathlib import Path
from types import ModuleType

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
            (join,) = plan["transitions"]
            self.assertAlmostEqual(
                plan["estimated_duration_s"], 10 + join["overlap_s"], places=4
            )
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
                    (join,) = v["plan"]["transitions"]
                    self.assertEqual(join["style"], "section_free_v1")
                    self.assertEqual(join["duration_bars"], 8)
                    self.assertLessEqual(
                        join["exit_s"] - join["entry_s"], join["overlap_s"] / 8
                    )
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


class RecipeComparisons(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import json
        import subprocess

        cls.tools = import_module("lab_tools.lab_recipes").TOOLS
        cls.default = {k: v.split()[0] for k, v in cls.tools.items()}
        # CI already uses Node for the player. Exercise the exact browser
        # bank in the Python worker instead of copying example requests.
        cls.bank = json.loads(
            subprocess.check_output(
                [
                    "node",
                    "--input-type=module",
                    "-e",
                    (
                        "import {presets} from './packages/web-player/src/lab-recipes.js';"
                        "import {labTools} from './deploy/serverless/api/lab-recipes.mjs';"
                        "console.log(JSON.stringify({presets,labTools}))"
                    ),
                ],
                cwd=Path(__file__).parents[1],
            )
        )

    def test_player_bank_and_worker_contract_on_synced_and_free_pairs(self):
        self.assertEqual(self.bank["labTools"], self.tools)
        self.assertEqual(
            import_module("lab_tools.recipe_catalog").CATALOG,
            {item["name"]: item["settings"] for item in self.bank["presets"]},
        )
        for bpm in (126, 80):
            rows = [track("a", 124), track("b", bpm)]
            before = deepcopy(rows)
            graphs = set()
            recipes = [p["settings"] for p in self.bank["presets"]]
            for i in range(0, len(recipes), 3):
                _, previews = compile_lab(rows, recipes[i : i + 3])
                for preview in previews:
                    plan = preview["plan"]
                    graphs.add(compile_graph(Path("."), plan)[1])
                    (join,) = plan["transitions"]
                    frames = -round(join["overlap_s"] * 44100)
                    for s, row in zip(plan["segments"], rows):
                        rate = s["target_bpm"] / s["source_bpm"]
                        self.assertLessEqual(abs(1 - rate), 0.070001)
                        self.assertGreaterEqual(s["start_s"], 0)
                        self.assertLessEqual(s["end_s"], row["duration_s"] + 1 / 44100)
                        frames += round((s["end_s"] - s["start_s"]) * 44100 / rate)
                        for loop in s.get("loops", []):
                            self.assertGreaterEqual(loop["start_s"], s["start_s"])
                            self.assertLessEqual(
                                loop["start_s"] + loop["length_s"], s["end_s"]
                            )
                            frames += loop["repeats"] * round(
                                loop["length_s"] * 44100 / rate
                            )
                    self.assertEqual(frames, round(preview["duration_s"] * 44100))
                    if bpm == 80:
                        self.assertLessEqual(
                            join["exit_s"] - join["entry_s"],
                            join["overlap_s"] / 8 + 1e-6,
                        )
            self.assertEqual(len(graphs), len(recipes))
            self.assertEqual(rows, before)

    def test_explicit_tempo_cues_and_trim_preserve_a_valid_local_phrase(self):
        rows = [track("a", 120), track("b", 125)]
        recipe = dict(
            self.default, tempo="bpm124", cueA="2", cueB="4", trimA="-3", trimB="+1"
        )
        _, previews = compile_lab(rows, [recipe, "auto", "auto"])
        plan = previews[0]["plan"]
        a, b = plan["segments"]
        old = previews[1]["plan"]["segments"]
        self.assertEqual([s["target_bpm"] for s in [a, b]], [124, 124])
        self.assertEqual([s["gain_db"] for s in [a, b]], [-9, -5])
        self.assertEqual(plan["transitions"][0]["duration_bars"], 16)
        self.assertAlmostEqual(b["start_s"] - old[1]["start_s"], 4 * 240 / 125)
        self.assertAlmostEqual(
            a["end_s"] - 16 * 240 / 120, (128 - 40 + 2) * 2, places=4
        )
        self.assertEqual(plan["adjustments"], [])
        self.assertEqual(
            [p["plan"]["technique"] for p in previews[1:]], ["layer", "fade"]
        )

    def test_bounds_fallback_and_invalid_controls(self):
        a, b = track("a", 120), track("b", 125)
        high = dict(self.default, tempo="bpm200", loopB="half", bars="8")
        low = dict(self.default, tempo="bpm60", blend="layer")
        for r in (high, low):
            p = compile_lab([a, b], [r, "auto", "auto"])[1][0]["plan"]
            self.assertTrue(p["adjustments"])
            self.assertTrue(
                all(
                    abs(s["target_bpm"] / s["source_bpm"] - 1) < 0.070001
                    for s in p["segments"]
                )
            )
        b["downbeats_s"] = []
        plan = compile_lab([a, b], [low, high, "auto"])[1][0]["plan"]
        self.assertEqual(plan["transitions"][0]["curve"], "qsin")
        self.assertTrue(any("sync" in note for note in plan["adjustments"]))
        for recipes in [
            [],
            "bad",
            [high, high, "auto"],
            ["auto", high],
            *[
                [r, "auto", "auto"]
                for r in (
                    None,
                    {},
                    dict(high, tempo="bpm201"),
                    dict(high, tail=";"),
                    dict(low, loopA=True),
                    dict(low, filters=[]),
                )
            ],
        ]:
            with self.assertRaises(ValueError):
                compile_lab([a, b], recipes)


class RankedMix(unittest.TestCase):
    def setUp(self):
        self.catalog = import_module("lab_tools.recipe_catalog").CATALOG
        self.compile = import_module("lab_tools.section_mix").compile_sections

    def test_pair_and_set_share_the_winning_automation(self):
        winners = set()
        for bpm, key, lufs, a, b, phase in [
            (124, "4A", -10, "inst", "intro", True),
            (124, "4A", -16, "inst", "intro", True),
            (128, "9B", -10, "inst", "intro", True),
            (128, "4A", -10, "verse", "chorus", True),
            (120, "4A", -10, "verse", "chorus", True),
            (125, "4A", -10, "inst", "verse", True),
            (85, "4A", -10, "inst", "intro", True),
            (175, "4A", -10, "inst", "intro", True),
            (120, "4A", -10, "inst", "intro", False),
        ]:
            rows = [track("a", 120), track("b", bpm)]
            rows[0]["sections"][1]["label"] = a
            rows[1]["sections"][0]["label"] = b
            rows[1]["key"]["camelot"] = key
            rows[1]["loudness"]["integrated_lufs"] = lufs
            if not phase:
                rows[1]["downbeats_s"] = []
            before = deepcopy(rows)
            fit, previews = compile_lab(rows)
            names = [p["plan"]["transitions"][0]["recipe_name"] for p in previews]
            self.assertEqual(len(set(names)), 3)
            for name, p in zip(names, previews):
                self.assertEqual(p["plan"]["recipe"], self.catalog[name])
            base = self.compile(rows)
            mix = self.compile(rows, ranked=True)
            self.assertEqual(mix, self.compile(rows, ranked=True))
            self.assertNotEqual(base["key"], mix["key"])
            self.assertEqual(base["duration_s"], mix["duration_s"])
            self.assertEqual(
                mix["plan"]["transitions"], previews[0]["plan"]["transitions"]
            )
            self.assertEqual(mix["plan"]["transitions"][0]["fit"], fit)
            self.assertEqual(rows, before)
            winners.add(names[0])
        self.assertGreaterEqual(len(winners), 7)

    def test_all_auditions_have_one_real_graph_and_never_replace_a_trio(self):
        rows = [track("a", 120), track("b", 124)]
        _, initial = compile_lab(rows)
        for settings in self.catalog.values():
            _, previews = compile_lab(rows, [settings], audition=True)
            self.assertEqual(len(previews), 1)
            self.assertEqual(previews[0]["plan"]["recipe"], settings)
            compile_graph(Path("."), previews[0]["plan"])
        self.assertEqual(compile_lab(rows)[1], initial)
        manual = initial[0]["plan"]["recipe"]
        _, mixed = compile_lab(rows, ["auto", manual, "auto"])
        self.assertEqual(mixed[1]["plan"]["recipe"], manual)
        self.assertTrue(all(mixed[i]["plan"]["recipe"] != manual for i in [0, 2]))
        for invalid in (None, [], ["auto"], [manual, "auto", "auto"]):
            with self.assertRaises(ValueError):
                compile_lab(rows, invalid, audition=True)

    def test_order_glides_and_joins_use_the_rendered_neighbors(self):
        rank = import_module("lab_tools.recipe_ranking").rank_recipes
        rows = [track(str(i), bpm) for i, bpm in enumerate([92, 142, 110, 126, 136])]
        rows[1]["key"]["camelot"] = "9B"
        plain = self.compile(rows)["plan"]
        plan = self.compile(rows, ranked=True)["plan"]
        self.assertEqual(plan["estimated_duration_s"], plain["estimated_duration_s"])
        self.assertTrue(any("tempo_ramp" in s for s in plan["segments"]))
        self.assertNotEqual(
            [s["track_id"] for s in plan["segments"]], [r["id"] for r in rows]
        )
        for i, original in enumerate(plain["transitions"]):
            left, right = plain["segments"][i : i + 2]
            ordered = [rows[int(x["track_id"])] for x in (left, right)]
            winner, _ = rank(ordered, original, left, right)
            self.assertEqual(plan["transitions"][i], winner)
            self.assertEqual(
                left.get("tempo_ramp"), plan["segments"][i].get("tempo_ramp")
            )
        compile_graph(Path("."), plan)

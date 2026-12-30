"""CI tests for the pure edit compiler. No analysis packages or cloud required."""

import sys
import unittest
from copy import deepcopy
from importlib import import_module
from pathlib import Path
from types import ModuleType

pkg = ModuleType("edit_tools")
pkg.__path__ = [str(Path(__file__).parents[1] / "src/dj_collection_set_builder")]
sys.modules[pkg.__name__] = pkg
editor = import_module("edit_tools.transition_plan")
engine = import_module("edit_tools.section_mix")


def row(i, tempo=127):
    bar = 240 / tempo
    return dict(
        id=str(i),
        bpm=tempo,
        duration_s=bar * 128,
        key={"camelot": "4A"},
        beats_s=[k * bar / 4 for k in range(512)],
        downbeats_s=[k * bar for k in range(128)],
        loudness={"integrated_lufs": -16},
        sections=[
            dict(start=a * bar, end=b * bar, label=name)
            for a, b, name in [
                (0, 16, "intro"),
                (16, 48, "chorus"),
                (48, 80, "verse"),
                (80, 96, "chorus"),
                (96, 128, "outro"),
            ]
        ],
    )


class EditPlan(unittest.TestCase):
    def setUp(self):
        self.rows = [row(i) for i in range(4)]
        self.plan = engine.compile_sections(self.rows)["plan"]

    def test_all_lengths_and_both_decks(self):
        before = deepcopy(self.plan)
        for deck in ["incoming", "outgoing"]:
            for bars in [1, 2, 4, 8]:
                loop = dict(deck=deck, bar=3, bars=bars, repeats=3)
                cut = editor.revise(self.plan, self.rows, 2, dict(loop=loop))
                self.assertEqual(self.plan, before)
                self.assertEqual([s["track_id"] for s in cut["window"]["segments"]], ["1", "2"])
                plan = cut["plan"]
                self.assertAlmostEqual(
                    plan["estimated_duration_s"] - before["estimated_duration_s"],
                    3 * bars * 240 / 127,
                    delta=3 / 44100,
                )
                for k in (0, 2):
                    self.assertEqual(plan["transitions"][k], before["transitions"][k])
                undo = editor.revise(plan, self.rows, 2, dict(removeLoop=True))
                self.assertEqual(undo["shift"], -cut["shift"])
                self.assertEqual(undo["plan"]["segments"], before["segments"])

    def test_move_both_cues_and_change_envelopes(self):
        spec = dict(
            outgoing=dict(label="chorus", occurrence=-1, bar=3),
            incoming=dict(label="chorus", occurrence=1, bar=2),
            blendBars=16,
            bassAfterBars=4,
            fadeBars=6,
        )
        result = editor.revise(self.plan, self.rows, 2, spec)
        left, right = result["plan"]["segments"][1:3]
        join = result["plan"]["transitions"][1]
        self.assertAlmostEqual(right["start_s"], 17 * 240 / 127)
        self.assertAlmostEqual(left["end_s"] - join["overlap_s"], 82 * 240 / 127)
        self.assertAlmostEqual(join["swap_s"], 4 * 240 / 127)
        self.assertAlmostEqual(join["hold_s"], join["overlap_s"] - 6 * 240 / 127)
        self.assertLess(result["shift"], 0)

    def test_two_neighbors_looping_the_same_track(self):
        first = editor.revise(
            self.plan,
            self.rows,
            1,
            dict(
                loop=dict(
                    deck="incoming", label="chorus", occurrence=1, bar=2, bars=2, repeats=2
                )
            ),
        )
        second = editor.revise(
            first["plan"],
            self.rows,
            2,
            dict(loop=dict(deck="outgoing", bar=5, bars=8, repeats=2)),
        )
        self.assertLess(first["last"] + first["shift"], second["first"])
        self.assertEqual(len(second["plan"]["segments"][1]["loops"]), 2)
        third = editor.revise(second["plan"], self.rows, 1, dict(removeLoop=True))
        # Removing the loop preserves the changed section cue.
        self.assertAlmostEqual(third["shift"] * 1024 / 44100, -4 * 240 / 127, delta=0.0233)
        self.assertEqual(third["plan"]["segments"][1]["start_s"], 17 * 240 / 127)
        self.assertEqual(third["plan"]["segments"][1]["loops"][0]["join"], 1)

    def test_unsafe_or_ambiguous_edits_fail_closed(self):
        for edit in [
            dict(outgoing=dict(label="chorus")),
            dict(incoming=dict(label="missing")),
            dict(outgoing=dict(label="intro")),
            dict(incoming=dict(label="outro")),
            dict(loop=dict(deck="incoming", bars=3, repeats=1)),
            dict(loop=dict(deck="incoming", bars=8, repeats=1, bar=26)),
            dict(loop=dict(deck="outgoing", bars=2, repeats=9)),
            dict(loop=dict(deck="outgoing", bars=True, repeats=1)),
            dict(loop=dict(deck="incoming", label="intro", bar=16, bars=2, repeats=1)),
            dict(bassAfterBars=28, fadeBars=5),
            dict(blendBars=4),
            dict(removeLoop=True),
            dict(command="ffmpeg"),
            {},
        ]:
            with self.subTest(edit=edit), self.assertRaises(ValueError):
                editor.revise(self.plan, self.rows, 2, edit)
        self.rows[1]["beats_s"] = []
        with self.assertRaisesRegex(ValueError, "grid"):
            editor.revise(
                self.plan, self.rows, 2, dict(loop=dict(deck="outgoing", bars=2, repeats=1))
            )

    def test_unsynced_join_uses_slower_clock(self):
        rows = [row(1, 137), row(2, 101)]
        parent = engine.compile_sections(rows)["plan"]
        plan = editor.revise(parent, rows, 1, dict(bassAfterBars=4))["plan"]
        join = plan["transitions"][0]
        self.assertEqual(join["style"], "section_free_v1")
        self.assertAlmostEqual(
            join["swap_s"], 4 * 240 / min(s["target_bpm"] for s in plan["segments"])
        )
        self.assertAlmostEqual(join["entry_s"] + join["attack_s"] / 2, join["swap_s"])
        self.assertAlmostEqual(join["exit_s"] - join["entry_s"], join["overlap_s"] / 16)
        edited = editor.revise(plan, rows, 1, dict(fadeBars=2))["plan"]
        fade = edited["transitions"][0]
        self.assertAlmostEqual(fade["exit_s"] - fade["hold_s"], 2 * join["attack_s"])
        self.assertEqual(fade["exit_s"], join["exit_s"])

    def test_edit_on_each_side_of_a_ramp_uses_the_correct_clock(self):
        rows = [row(i, b) for i, b in enumerate((100, 112, 125))]
        plan = engine.compile_sections(rows)["plan"]
        bridge = plan["segments"][1]
        for index, deck in enumerate(("incoming", "outgoing")):
            clock = bridge if not index else bridge["tempo_ramp"]
            cut = editor.revise(
                plan,
                rows,
                index + 1,
                dict(loop=dict(deck=deck, bar=2, bars=2, repeats=2)),
            )
            self.assertEqual(
                cut["window"]["segments"][1 - index]["target_bpm"], clock["target_bpm"]
            )
            self.assertFalse(any("tempo_ramp" in s for s in cut["window"]["segments"]))
            self.assertAlmostEqual(
                cut["plan"]["estimated_duration_s"] - plan["estimated_duration_s"],
                4 * 240 / clock["target_bpm"],
                delta=2 / 44100,
            )
            plan = cut["plan"]
        with self.assertRaisesRegex(ValueError, "tempo change"):
            editor.revise(
                plan,
                rows,
                2,
                dict(outgoing=dict(label="verse", bar=1), removeLoop=True),
            )

    def test_no_crossing_of_the_hour_limit(self):
        rows = [row(i, 65) for i in range(10)]
        plan = engine.compile_sections(rows)["plan"]
        with self.assertRaisesRegex(ValueError, "hour"):
            for i in range(1, 10):
                plan = editor.revise(
                    plan, rows, i, dict(loop=dict(deck="incoming", bars=8, repeats=8))
                )["plan"]

    def test_whole_sections_replace_outgoing_tail_and_restore(self):
        plan = self.plan
        join = plan["transitions"][0]
        segment = plan["segments"][0]
        end = segment["end_s"]
        step = join["overlap_s"] * editor.rate(segment) / 4
        start = end - 4 * step
        self.rows[0]["sections"] = [
            dict(label="intro", start=0, end=start),
            *[dict(label="inst", start=start+i*step, end=start+(i+1)*step) for i in range(4)]
        ]
        def render(**kw):
            spec = dict(deck="outgoing", first=2, last=3, repeats=1, mode="auto")
            spec.update(**kw)
            return editor.revise(plan, self.rows, 1, dict(sectionLoop=spec))

        auto = render()
        changed = auto["plan"]
        self.assertEqual(auto["shift"], 0)
        self.assertEqual(auto, render(mode="exit", replaceFirst=4, replaceLast=5))
        self.assertEqual(changed["segments"][1:], plan["segments"][1:])
        self.assertEqual(changed["transitions"][1:], plan["transitions"][1:])
        self.assertAlmostEqual(auto["window"]["segments"][0]["end_s"], start + 2*step, delta=.0001)
        loop, = changed["segments"][0]["loops"]
        self.assertTrue(loop["exit"])
        self.assertEqual(loop["repeats"], 1)
        self.assertEqual(editor.revise(changed, self.rows, 1, dict(removeLoop=True))["plan"]["segments"], plan["segments"])
        self.assertGreater(render(mode="continue")["shift"], 0)
        self.assertGreater(render(last=2)["shift"], 0)
        self.assertLess(render(last=2, mode="exit")["shift"], 0)
        for overrides in [dict(first=1), dict(last=8), dict(last=1), dict(mode="exit",replaceFirst=4,replaceLast=4)]:
            with self.assertRaises(ValueError):
                render(**overrides)

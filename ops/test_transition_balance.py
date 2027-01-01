"""Dependency-free checks for the hosted DJ gain policy."""

from copy import deepcopy
from hashlib import sha256
from importlib import import_module
import json
import unittest

from ops.test_transition_plan import editor, engine, row

policy = import_module("edit_tools.transition_balance")
graph = import_module("edit_tools.section_graph")


def profile(level, seconds=320):
    # The two meters have different trailing windows and warmup periods.
    def code(t, width):
        if t < width:
            return 0
        value = level((t - width / 2) / 10) if callable(level) else level
        return 255 if value is None else round((value + 100) * 2)
    return bytes(code(t, w) for t in range(1, 10 * seconds + 1) for w in (4, 30))


def gains(compiled):
    return [s["gain_db"] for s in compiled["plan"]["segments"]]


def fixture(*tempos):
    rows = [row(i, bpm) for i, bpm in enumerate(tempos)]
    for r in rows:
        r["loudness"]["true_peak_dbtp"] = -5
    compiled = engine.compile_sections(rows)
    return compiled, [rows[int(s["track_id"])] for s in compiled["plan"]["segments"]]


class Balance(unittest.TestCase):
    def test_match_only_the_selected_handles_and_keep_the_previous_seam(self):
        compiled, rows = fixture(120, 120, 120)
        before = deepcopy(compiled)
        profiles = [profile(-16), profile(lambda t: -13 if 192 < t < 202 else -16),
                    profile(lambda t: -19 if 54 < t < 64 else -16)]
        policy.balance(compiled, rows, profiles)
        a, b, c = gains(compiled)
        self.assertLess(abs(a - b), 1)
        self.assertLess(abs(b + 6 - c), 2)
        self.assertAlmostEqual(a + b + c, 0, places=3)
        self.assertNotEqual(before["key"], compiled["key"])
        self.assertEqual(before["duration_s"], compiled["duration_s"])
        self.assertEqual(compiled["key"], sha256(json.dumps(compiled["plan"], sort_keys=True).encode()).hexdigest())
        policy.balance(before, rows, profiles)
        self.assertEqual(before, compiled)

    def test_clock_positions_follow_render_order_exit_rate_and_actual_loop_visits(self):
        compiled, rows = fixture(125, 100, 112)
        self.assertEqual([r["id"] for r in rows], ["0", "2", "1"])
        middle = compiled["plan"]["segments"][1]
        self.assertAlmostEqual(policy._position(middle, 20, 5, True),
                               middle["start_s"] + 5 * engine.speed(middle))
        self.assertAlmostEqual(policy._position(middle, 20, 5, False),
                               middle["end_s"] - 15 * engine.speed(middle["tempo_ramp"]))
        clip = dict(start_s=10, end_s=26, source_bpm=120, target_bpm=120,
                    loops=[dict(start_s=16, length_s=2, repeats=2)])
        for incoming in (True, False):
            self.assertEqual([policy._position(clip, 20, t, incoming) for t in (5, 7, 9, 11, 13)],
                             [15, 17, 17, 17, 19])

    def test_missing_data_quiet_breaks_and_silence_cannot_lift_a_deck(self):
        for level in (None, profile(None), profile(-40), profile(-100)):
            compiled, rows = fixture(120, 120)
            policy.balance(compiled, rows, [profile(-13), level])
            self.assertEqual(gains(compiled), [0, 0])
            cut = compiled["plan"]["transitions"][0]["upper_cut_db"]
            self.assertTrue(cut == 2 or 0 <= cut < .01)

    def test_early_silence_and_ending_tail_leave_the_other_deck_open(self):
        compiled, rows = fixture(120, 120)
        policy.balance(compiled, rows, [profile(lambda t: -100 if t >= 234 else -16),
                                        profile(lambda t: -100 if t < 20 else -16)])
        join = compiled["plan"]["transitions"][0]
        self.assertAlmostEqual(join["upper_cut_db"], 3.01)
        self.assertEqual(join["upper_start_s"], 20)
        self.assertAlmostEqual(join["upper_end_s"], 41.7)
        self.assertEqual(gains(compiled), [0, 0])

    def test_limit_trims_when_peaks_or_source_gain_leave_little_room(self):
        for peak, maximum in ((-0.5, 0.5), (None, 0), (float("nan"), 0)):
            compiled, rows = fixture(120, 120)
            rows[1]["loudness"]["true_peak_dbtp"] = peak
            policy.balance(compiled, rows, [profile(-11), profile(-21)])
            self.assertEqual(gains(compiled), [-3, maximum])
        _, rows = fixture(120, 120)
        rows[1]["loudness"].update(integrated_lufs=-30, true_peak_dbtp=-12)
        compiled = engine.compile_sections(rows)
        policy.balance(compiled, rows, [profile(-16), profile(-30)])
        self.assertEqual(gains(compiled), [-3, 6])

    def test_revision_keeps_trims_and_recalculates_only_the_edited_blend(self):
        compiled, rows = fixture(120, 120, 120)
        parent = compiled["plan"]
        edit = dict(loop=dict(deck="incoming", bars=2, bar=1, repeats=2))
        legacy = editor.revise(parent, rows, 2, edit)
        original = deepcopy(legacy)
        policy.balance(legacy, rows[1:], [None, None])
        self.assertEqual(original, legacy)
        policy.balance(compiled, rows, [profile(-14), profile(-16), profile(-18)])
        original = deepcopy(parent)
        cut = editor.revise(parent, rows, 2, edit)
        policy.balance(cut, rows[1:], [profile(-16), profile(-100)])
        self.assertEqual(parent, original)
        self.assertEqual(gains(cut), gains(compiled))
        self.assertEqual(cut["plan"]["transitions"][0], original["transitions"][0])
        self.assertEqual(cut["plan"]["transitions"][1]["upper_cut_db"], 0)
        self.assertEqual(cut["window"]["transitions"][0], cut["plan"]["transitions"][1])

    def test_equal_power_only_on_complementary_free_fades(self):
        from pathlib import Path
        compiled, rows = fixture(137, 101)
        policy.balance(compiled, rows, [None, None])
        plan = compiled["plan"]
        self.assertEqual(plan["transitions"][0]["curve"], "qsin")
        self.assertEqual(graph.compile_graph(Path("."), plan)[1].count(":curve=qsin"), 2)
        edited = editor.revise(plan, rows, 1, dict(fadeBars=2))
        policy.balance(edited, rows, [None, None])
        self.assertNotIn("curve", edited["window"]["transitions"][0])


class RankedEnvelopes(unittest.TestCase):
    def test_balance_only_reduces_simultaneously_open_upper_bands(self):
        for first, second, expected in [
            ("inst", "intro", "Long blend"),
            ("inst", "verse", "Mid exchange"),
            ("verse", "chorus", "Quick cut"),
        ]:
            rows = [row(0, 120), row(1, 120)]
            for section in rows[0]["sections"]:
                section["label"] = first
            for section in rows[1]["sections"]:
                section["label"] = second
            compiled = engine.compile_sections(rows, ranked=True)
            policy.balance(compiled, rows, [profile(-16), profile(-16)])
            join = compiled["plan"]["transitions"][0]
            self.assertEqual(join["recipe_name"], expected)
            self.assertEqual("upper_cut_db" in join, expected == "Long blend")

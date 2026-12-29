"""Synthetic command and provider tests, without credentials or network calls."""

import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location(
    "edit_intent", Path(__file__).parents[1] / "deploy/serverless/mix/edit_intent.py"
)
intent = importlib.util.module_from_spec(spec)
spec.loader.exec_module(intent)

PLAN = {
    "segments": [{"track_id": "private"}] * 3,
    "transitions": [
        {},
        dict(duration_bars=16, overlap_s=32, swap_s=16, hold_s=28, attack_s=0.04),
    ],
}
ROWS = [
    dict(id="private", sections=[dict(label=s) for s in labels])
    for labels in [
        ["intro", "solo"],
        ["start", "chorus", "break", "chorus"],
        ["intro", "verse", "inst", "verse", "outro", "end"],
    ]
]


def envelope(**fields):
    arguments = dict.fromkeys(intent.PARAMETERS["properties"])
    arguments.update(decision="edit")
    arguments.update(fields)
    return dict(
        status="completed",
        output=[
            dict(type="reasoning"),
            dict(
                type="function_call",
                status="completed",
                name="edit_transition",
                arguments=json.dumps(arguments),
            ),
        ],
    )


def translate(prompt):
    return intent.translate(prompt, 2, PLAN, ROWS)


class EditIntent(unittest.TestCase):
    def test_every_button_has_a_local_path(self):
        with patch.object(intent, "_request") as request:
            for bars in (1, 2, 4, 8):
                for deck in ("incoming", "outgoing"):
                    prompt = f"Loop the first {bars} bars of the {deck} track once."
                    self.assertEqual(
                        translate(prompt),
                        dict(
                            loop=dict(
                                deck=deck,
                                bars=bars,
                                repeats=1,
                                bar=1,
                            )
                        ),
                    )
            self.assertEqual(translate("Remove the loop."), dict(removeLoop=True))
            self.assertEqual(translate("Swap the bass after 4 bars."), dict(bassAfterBars=4))
            self.assertEqual(translate("Fade out over the last 1 bar."), dict(fadeBars=1))
            self.assertEqual(translate("Blend over 32 bars."), dict(blendBars=32))
            self.assertEqual(
                translate("Start the incoming track at its first verse."),
                dict(incoming=dict(label="verse", occurrence=1, bar=1)),
            )
            self.assertEqual(
                translate("Start the blend at the last chorus of the outgoing track."),
                dict(outgoing=dict(label="chorus", occurrence=-1, bar=1)),
            )
            request.assert_not_called()

    def test_rejects_invalid_examples_without_billing(self):
        with patch.object(intent, "_request") as request:
            for prompt in (
                "Blend over 6 bars.",
                "Loop the first 3 bars of the outgoing track.",
                "Swap the bass after 0 bars.",
                "Start the incoming track at its first solo.",
                "x" * 1001,
                "",
            ):
                with self.assertRaises(ValueError):
                    translate(prompt)
            request.assert_not_called()

    def test_strict_single_call_presents_only_pair_and_prompt(self):
        prompt = "Repite una vez 2 compases desde el quinto compás del segundo verso entrante y cruza los bajos tras 4."
        loop = dict(deck="incoming", label="verse", occurrence=2, bar=5, bars=2, repeats=1)
        with patch.object(
            intent, "_request", return_value=envelope(loop=loop, bassAfterBars=4)
        ) as request:
            self.assertEqual(translate(prompt), dict(loop=loop, bassAfterBars=4))
            request.assert_called_once()
            (payload,) = request.call_args.args
            self.assertFalse(payload["store"])
            self.assertFalse(payload["parallel_tool_calls"])
            self.assertEqual(payload["tool_choice"]["name"], "edit_transition")
            (tool,) = payload["tools"]
            self.assertTrue(tool["strict"])
            self.assertNotIn("private", json.dumps(payload))
            data = json.loads(payload["input"])
            self.assertEqual(data["request"], prompt)
            self.assertEqual(data["sections"]["outgoing"], ["chorus", "break", "chorus"])
            self.assertEqual(data["current"]["fadeBars"], 2)

    def test_relative_edits_only_see_current_join_loop(self):
        outgoing = dict(
            track_id="private",
            end_s=100,
            source_bpm=120,
            target_bpm=120,
            loops=[dict(join=0), dict(join=1, start_s=70, length_s=4, repeats=2)],
        )
        plan = {**PLAN, "segments": [{}, outgoing, {}]}
        loop = dict(deck="outgoing", label=None, occurrence=None, bar=2, bars=2, repeats=3)
        with patch.object(intent, "_request", return_value=envelope(loop=loop)) as request:
            edit = intent.translate("Repeat that loop one more time.", 2, plan, ROWS)
            (payload,) = request.call_args.args
            current = json.loads(payload["input"])["current"]
            self.assertEqual(current["loop"], dict(deck="outgoing", bar=2, bars=2, repeats=2))
            self.assertEqual(edit, dict(loop=dict(deck="outgoing", bar=2, bars=2, repeats=3)))
            self.assertNotIn("private", str(payload))

    def test_no_unsupported_fields_ambiguous_labels_or_incomplete_responses(self):
        loop = dict(deck="incoming", bar=1, bars=2, repeats=1, label=None, occurrence=None)
        valid = envelope(loop=loop)
        for reply in [
            {**valid, "output": valid["output"] * 2},
            {**valid, "status": "incomplete"},
            dict(status="completed", output=[dict(type="message")]),
            envelope(decision="unsupported", blendBars=8),
            envelope(decision="ambiguous"),
            envelope(),
            envelope(incoming=dict(label="verse", bar=1, occurrence=None)),
            envelope(incoming=dict(label="intro", bar=1, occurrence=0)),
            envelope(outgoing=dict(label="verse", bar=1, occurrence=1)),
            envelope(loop=loop, removeLoop=True),
            envelope(loop=loop, filename="private"),
            envelope(loop={**loop, "deck": "third"}),
            envelope(loop={**loop, "bar": 16}),
            envelope(loop={**loop, "repeats": True}),
            envelope(loop={**loop, "bars": 3}),
            envelope(loop={**loop, "occurrence": 3}),
            envelope(fadeBars=1.5),
        ]:
            with (
                self.subTest(reply=reply),
                patch.object(intent, "_request", return_value=reply),
            ):
                with self.assertRaises(ValueError):
                    translate("Blend over 16 bars. Also change the set list.")

    def test_provider_failure_is_private_and_never_replayed(self):
        with patch.object(intent, "_request", side_effect=TimeoutError("private")) as request:
            with self.assertRaisesRegex(ValueError, "Could not confirm") as error:
                translate("Give the outgoing track a longer fade.")
            self.assertNotIn("private", str(error.exception))
            request.assert_called_once()

    def test_numbered_sections_never_become_bars(self):
        with patch.object(intent, "_request") as model:
            command = translate(
                "For transition 2, instead of sections 5 and 6 of outgoing track, "
                "repeat sections 3 and 4. That means: create a loop for sections 3 and 4 of outgoing track"
            )
            self.assertEqual(command, dict(sectionLoop=dict(
                deck="outgoing", first=3, last=4, repeats=1, mode="exit", replaceFirst=5, replaceLast=6
            )))
            for text in ["Loop blocks 3–4 on the first song", "Repeat sections 3 through 4 of outgoing track once",
                         "Play sections 3 and 4 twice on the outgoing track"]:
                self.assertEqual(translate(text)["sectionLoop"], dict(
                    deck="outgoing", first=3, last=4, repeats=1, mode="auto"
                ))
            self.assertEqual(translate("Loop sections 3 and 4 of outgoing track, end after the second pass")["sectionLoop"],
                             dict(deck="outgoing", first=3, last=4, repeats=1, mode="exit"))
            self.assertEqual(translate("Loop section 1 of incoming track twice")["sectionLoop"]["repeats"], 2)
            for text in ["Loop sections 1 and 3 of outgoing", "Repeat sections 3 and 4",
                         "Loop sections 5–3 of outgoing", "Loop sections 1 and 2 of incoming then exit",
                         "Loop section 2 of incoming and swap tracks", "Loop sections 3 and 4 of outgoing 12 times",
                         "Repeat section 2 of incoming and section 3 of outgoing", "Loop sections 1–3 of outgoing 1.5 times"]:
                with self.subTest(text=text), self.assertRaises(ValueError):
                    translate(text)
            model.assert_not_called()

    def test_explicit_cue_out_is_the_end_of_the_final_loop_visit(self):
        with patch.object(intent, "_request") as model:
            spec = translate(
                "For transition 2, instead of sections 5 and 6 of outgoing track, repeat sections 3 and 4. "
                "That means: create a loop for sections 3 and 4 of outgoing track. "
                "Cue out at the end of section 4 after the second pass."
            )["sectionLoop"]
            self.assertEqual(spec, dict(deck="outgoing", first=3, last=4, repeats=1,
                                        mode="exit", replaceFirst=5, replaceLast=6))
            for prompt, repeats in [
                ("Play sections 3 and 4 on outgoing, cue out at the end of section 4 after the second pass.", 1),
                ("Play blocks 3–4 twice on the first song and cue-out at the end of block 4 on its 2nd pass.", 1),
                ("Loop section 4 on the outgoing track, then set the cue out point to the end of section 4.", 1),
                ("Repeat sections 3 and 4 on outgoing. Cue out at the end of section 4 after the third pass.", 2),
                ("Loop sections 3 and 4 of outgoing once. Set cue-out at the end of section 4 and skip sections 5 and 6.", 1),
            ]:
                with self.subTest(prompt=prompt):
                    loop = translate(prompt)["sectionLoop"]
                    self.assertEqual((loop["last"], loop["repeats"], loop["mode"]), (4, repeats, "exit"))
            model.assert_not_called()

    def test_cue_out_rejects_conflicting_decks_sections_and_passes(self):
        with patch.object(intent, "_request") as model:
            for prompt in [
                "Loop sections 3 and 4 of incoming and cue out at the end of section 4",
                "Loop sections 3 and 4 of outgoing. Cue out at the end of section 3.",
                "Loop section 4 of outgoing twice. Cue out at the end of section 4 after the second pass.",
                "Loop section 4 of outgoing. Cue out at the end of section 4 after the first pass.",
                "Loop section 4 of outgoing. Cue out at the end of section 4 after the 10th pass.",
                "Loop section 4 of outgoing then continue. Cue out at the end of section 4.",
                "Loop section 4 of outgoing. Cue out at the end of section 4 and cue out at the end of section 5.",
            ]:
                with self.subTest(prompt=prompt), self.assertRaises(ValueError):
                    translate(prompt)
            model.assert_not_called()

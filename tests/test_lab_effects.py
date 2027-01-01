"""Audit synthetic signals through the actual FFmpeg recipe inserts and sends."""

import subprocess

import numpy as np
import pytest

from dj_collection_set_builder.lab_effects import inserts, pitch_chain, send_tail
from dj_collection_set_builder.lab_recipes import TOOLS
from dj_collection_set_builder.section_mix import RATE

SIZE = RATE * 6
STOP = RATE * 4
BEAT = RATE // 2
BASE = {k: v.split()[0] for k, v in TOOLS.items()}


def signal():
    seconds = np.arange(SIZE) / RATE
    return np.stack(
        [0.15 * np.sin(2 * np.pi * hz * seconds) for hz in [500, 700]], axis=1
    )


def run(audio, graph):
    raw = subprocess.check_output(
        [
            "ffmpeg",
            "-v",
            "error",
            "-f",
            "f32le",
            "-ar",
            str(RATE),
            "-ac",
            "2",
            "-i",
            "pipe:0",
            "-filter_complex_threads",
            "1",
            "-filter_complex",
            ";".join(graph),
            "-map",
            "[out]",
            "-f",
            "f32le",
            "-",
        ],
        input=audio.astype("<f4").tobytes(),
    )
    return np.frombuffer(raw, dtype="<f4").reshape(-1, 2)


def effect(audio, **settings):
    graph = []
    end = inserts(
        graph,
        "[0:a]",
        {**BASE, **settings},
        {"overlap_s": 4, "swap_s": 2},
        0,
        SIZE,
        120,
    )
    result = run(audio, graph + [end + "anull[out]"])
    assert result.shape == audio.shape
    return result


def rms(x):
    return np.sqrt(np.mean(x * x))


@pytest.mark.parametrize(
    "mode,ratio", [("vinyl", 1.05), ("up2", 2 ** (2 / 12)), ("down", 2 ** (-1 / 12))]
)
def test_independent_pitch_and_target_speed(mode, ratio):
    chain = pitch_chain({"source_bpm": 120, "target_bpm": 126}, mode)
    out = run(signal(), ["[0:a]" + chain + "anull[out]"])
    assert abs(len(out) - SIZE / 1.05) < 0.04 * RATE
    peak = np.argmax(abs(np.fft.rfft(out[RATE : 2 * RATE, 0])))
    assert abs(peak - 500 * ratio) <= 2


def test_filter_cutoff_sweeps_and_gate_preserves_stereo():
    audio = signal()
    high = effect(audio, filterA="high")
    assert rms(high[2 * RATE : 3 * RATE]) > 0.09
    assert rms(high[STOP - 1000 : STOP]) < 0.03
    gate = effect(audio, rhythm="gate")
    assert rms(gate[3 * RATE + 2000 : 3 * RATE + 6000]) > 0.09
    assert rms(gate[3 * RATE + 15000 : 3 * RATE + 19000]) < 0.02
    for i, hz in enumerate([500, 700]):
        assert np.argmax(abs(np.fft.rfft(gate[2 * RATE : 3 * RATE, i]))) == hz


def test_platter_moves_change_one_beat_then_return_to_the_running_audio():
    audio = signal()
    sounds = []
    for mode in ("brake", "spin", "scratch", "reverse"):
        result = effect(audio, platter=mode)
        assert np.allclose(
            result[: STOP - BEAT - 300], audio[: STOP - BEAT - 300], atol=1e-6
        )
        assert np.allclose(result[STOP + 300 :], audio[STOP + 300 :], atol=1e-6)
        move = result[STOP - BEAT : STOP]
        assert rms(move) > 0.04
        assert rms(move - audio[STOP - BEAT : STOP]) > 0.05
        assert all(rms(move - other) > 0.05 for other in sounds)
        sounds.append(move)


@pytest.mark.parametrize(
    "mode", ["echo", "half", "dotted", "ping", "dub", "room", "hall"]
)
def test_post_fader_throw_outlasts_a_cut_without_extending_the_mix(mode):
    audio = signal()
    audio[STOP:] = 0
    graph = []
    end = send_tail(graph, "[0:a]", mode, STOP, BEAT, SIZE)
    result = run(audio, graph + [end + "anull[out]"])
    assert result.shape == audio.shape
    assert rms(result[STOP : STOP + BEAT]) > 0.001
    assert rms(result[STOP : STOP + BEAT]) > rms(result[-BEAT:])

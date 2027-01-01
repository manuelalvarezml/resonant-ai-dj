"""Synthetic FFmpeg integration. No catalog audio, accounts or model calls."""

import subprocess
from hashlib import sha256
from pathlib import Path

import pytest

from dj_collection_set_builder.section_hls import render_hls
from dj_collection_set_builder.section_mix import compile_sections
from dj_collection_set_builder.transition_balance import balance
from dj_collection_set_builder.transition_plan import revise
from dj_collection_set_builder.transition_render import render_edit


def sources(path):
    rows = []
    for i, tempo in enumerate((124, 123, 125)):
        file = path / "source.mp3"
        # The first two bars have a different tone from the rest so an
        # accidentally extended hold cannot masquerade as a rendered loop.
        bar = 240 / tempo
        subprocess.run(
            [
                "ffmpeg",
                "-loglevel",
                "error",
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency={500 + 300 * i}:duration={2 * bar}",
                "-f",
                "lavfi",
                "-i",
                f"sine=frequency={600 + 300 * i}:duration={31 * bar}",
                "-filter_complex",
                "concat=v=0:a=1",
                "-ac",
                "2",
                str(file),
            ],
            check=True,
        )
        digest = sha256(file.read_bytes()).hexdigest()
        file.rename(path / (digest + ".mp3"))
        rows.append(
            dict(
                id=digest,
                bpm=tempo,
                duration_s=32 * bar,
                key={"camelot": "4A"},
                beats_s=[i * bar / 4 for i in range(128)],
                downbeats_s=[i * bar for i in range(32)],
                loudness={"integrated_lufs": -16},
                sections=[
                    dict(start=a * bar, end=b * bar, label=label)
                    for a, b, label in [(0, 8, "intro"), (8, 20, "verse"), (20, 32, "outro")]
                ],
            )
        )
    return rows


def hashes(path):
    return subprocess.check_output(
        [
            "ffprobe",
            "-v",
            "error",
            "-show_packets",
            "-show_data_hash",
            "sha256",
            "-show_entries",
            "packet=data_hash",
            "-of",
            "csv=p=0",
            str(path),
        ]
    ).splitlines()


@pytest.mark.parametrize("balanced", [False, True])
def test_edit_reuses_packets_and_repeats_measured_audio(tmp_path: Path, balanced):
    import numpy as np

    rows = sources(tmp_path)
    compiled = compile_sections(rows)
    profiles = [bytes([0, code]) * 700 for code in (170, 165, 171)]
    if balanced:
        balance(compiled, rows, profiles)
    render_hls(tmp_path, compiled, tmp_path / "base")
    parent = tmp_path / "base/mix.m4a"
    original = sha256(parent.read_bytes()).hexdigest()
    plan = compiled["plan"]
    requests = [
        (1, dict(loop=dict(deck="incoming", bars=2, bar=1, repeats=2))),
        (2, dict(loop=dict(deck="outgoing", bars=1, bar=4, repeats=1), bassAfterBars=2)),
        (1, dict(removeLoop=True, outgoing=dict(label="verse", bar=6), fadeBars=3)),
    ]
    for i, (join, edit) in enumerate(requests):
        cut = revise(plan, rows, join, edit)
        if balanced:
            balance(cut, rows[join - 1:join + 1], profiles[join - 1:join + 1])
        out = tmp_path / str(i)
        stages = []
        result = render_edit(tmp_path, parent, cut, out, on_stage=stages.append)
        assert stages == ["rendering", "stitching", "verifying"]
        child = out / "mix.m4a"
        old, new = hashes(parent), hashes(child)
        a, b = cut["first"], cut["last"]
        assert 0 < a < b < len(old)
        assert old[:a] == new[:a]
        assert old[b:] == new[b + cut["shift"] :]
        assert old[a:b] != new[a : b + cut["shift"]]
        assert result["reused_packets"] == len(old) - b + a
        assert result["encoded_packets"] == b + cut["shift"] - a
        assert result["patch_measurements"]["aac"]["true_peak"] <= -1
        assert abs(result["duration_s"] - cut["plan"]["estimated_duration_s"]) < 0.06
        if i == 0:
            # Check the original phrase, two additional visits, then release.
            raw = subprocess.check_output(
                [
                    "ffmpeg",
                    "-loglevel",
                    "error",
                    "-ss",
                    str(cut["editStart_s"]),
                    "-t",
                    "15",
                    "-i",
                    str(child),
                    "-ac",
                    "1",
                    "-f",
                    "f32le",
                    "-",
                ]
            )
            signal = np.frombuffer(raw, dtype="<f4")
            for k in range(4):
                start = round((0.6 + k * 480 / 124) * 44100)
                spectrum = abs(np.fft.rfft(signal[start : start + 44100]))
                low = max(spectrum[780:820])
                high = max(spectrum[880:920])
                assert low > 5 * high if k < 3 else high > 5 * low
        parent, plan = child, cut["plan"]
    assert sha256((tmp_path / "base/mix.m4a").read_bytes()).hexdigest() == original


def test_declines_broken_parent_before_encoding(tmp_path):
    from dj_collection_set_builder.transition_render import packet_table

    broken = tmp_path / "parent.m4a"
    broken.write_bytes(b"truncated")
    with pytest.raises(subprocess.CalledProcessError):
        packet_table(broken)


def test_section_pair_replaces_tail_without_moving_next_track(tmp_path):
    """Four distinguishable test tones prove both the rewind and the exit."""
    import numpy as np

    rows = sources(tmp_path)
    bar = 240 / 124
    # Keep the same section compiler inputs, change the fixture signal.
    tone = tmp_path / "tones.mp3"
    inputs = []
    for hz, bars in [(440, 20), (510, 2), (610, 2), (710, 2), (760, 7)]:
        inputs += ["-f", "lavfi", "-i", f"sine=frequency={hz}:duration={bars*bar}"]
    subprocess.run(["ffmpeg", "-loglevel", "error", *inputs, "-filter_complex",
                    "concat=n=5:v=0:a=1", "-ac", "2", str(tone)], check=True)
    rows[0]["id"] = sha256(tone.read_bytes()).hexdigest()
    tone.rename(tmp_path / (rows[0]["id"] + ".mp3"))
    compiled = compile_sections(rows)
    render_hls(tmp_path, compiled, tmp_path / "base")
    parent = tmp_path / "base/mix.m4a"
    rows[0]["sections"] = [
        dict(start=a*bar, end=b*bar, label="inst")
        for a, b in [(0, 20), (20, 22), (22, 24), (24, 26), (26, 28)]
    ]
    edit = dict(sectionLoop=dict(deck="outgoing", first=2, last=3, repeats=1,
                                 mode="exit", replaceFirst=4, replaceLast=5))
    cut = revise(compiled["plan"], rows, 1, edit)
    assert cut["shift"] == 0
    render_edit(tmp_path, parent, cut, tmp_path / "edited")
    child = tmp_path / "edited/mix.m4a"
    old, new = hashes(parent), hashes(child)
    assert old[:cut["first"]] == new[:cut["first"]]
    assert old[cut["last"]:] == new[cut["last"]:]
    raw = subprocess.check_output([
        "ffmpeg", "-loglevel", "error", "-ss", str(cut["editStart_s"]), "-t", "16",
        "-i", str(child), "-ac", "1", "-f", "f32le", "-",
    ])
    signal = np.frombuffer(raw, dtype="<f4")
    for i, hz in enumerate([510, 610, 510, 610]):
        offset = round((0.5 + 2*i*bar)*44100)
        power = abs(np.fft.rfft(signal[offset:offset+44100]))
        assert abs(np.argmax(power[490:780])+490-hz) <= 1
        assert max(power[707:714].max(), power[757:764].max()) < power[hz]*0.02


def test_lab_distinct_audio_and_separate_faders(tmp_path: Path):
    import numpy as np

    from dj_collection_set_builder.mix_lab import compile_lab

    rows = sources(tmp_path)[:2]
    rows[1]["downbeats_s"] = []
    from dj_collection_set_builder.recipe_catalog import CATALOG

    reason, previews = compile_lab(rows, [CATALOG[k] for k in ("Crossfade", "Quick cut", "Fade through")])
    assert reason == "phase"
    levels = {}
    for c in previews:
        name = c["plan"]["technique"]
        out = tmp_path / name
        result = render_hls(tmp_path, c, out)
        assert result["measurements"]["aac"]["true_peak"] <= -1
        audio = np.frombuffer(subprocess.check_output([
            "ffmpeg", "-loglevel", "error", "-i", str(out / "mix.m4a"),
            "-ac", "1", "-ar", "8000", "-f", "f32le", "-",
        ]), dtype="<f4")
        middle = round((5 + c["plan"]["transitions"][0]["swap_s"]) * 8000)
        # AAC priming is less than 25 ms. Check the level over 100 ms.
        def rms(offset):
            start = middle + round(offset * 8000)
            return np.sqrt(np.mean(audio[start:start + 800] ** 2))
        levels[name] = rms(-.05) / rms(-3)
        assert rms(3) > .01
    assert levels["dip"] < .05
    assert .45 < levels["fade"] < .86
    assert levels["cut"] > levels["fade"]


@pytest.mark.parametrize("a,b", [(0.93, 1.07), (1.07, 0.93)])
def test_tempo_glide_keeps_transients_on_the_clock_and_preserves_pitch(a, b):
    """A duration check alone would miss drift concealed by trailing padding."""
    import numpy as np

    from dj_collection_set_builder.section_graph import tempo_graph
    from dj_collection_set_builder.section_mix import RATE, duration_s, ramp_points

    segment = dict(
        start_s=0,
        end_s=80,
        source_bpm=120,
        target_bpm=120 * a,
        tempo_ramp=dict(start_s=10.1, end_s=70.1, source_bpm=120, target_bpm=120 * b),
    )
    beats = np.arange(1, 79, 0.5).tolist()
    segment["tempo_ramp"]["points"] = ramp_points(segment, beats)
    size = round(duration_s(segment) * RATE)
    filters = []
    label = tempo_graph(filters, "[0:a]asetpts=PTS-STARTPTS,", segment, 0, size)
    audio = np.zeros((80 * RATE, 2), dtype="<f4")
    pulse = np.hanning(441) * np.sin(np.arange(441) * 0.1)
    for t in beats:
        j = round(t * RATE)
        audio[j : j + 441, 0] = pulse
    audio[:, 1] = 0.12 * np.sin(2 * np.pi * 550 * np.arange(len(audio)) / RATE)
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
            ";".join(filters + [label + "anull[out]"]),
            "-map",
            "[out]",
            "-f",
            "f32le",
            "pipe:1",
        ],
        input=audio.tobytes(),
    )
    out = np.frombuffer(raw, dtype="<f4").reshape(-1, 2)
    assert len(out) == size
    # Independently integrate the analytical velocity on a one-ms clock.
    t = np.arange(0, size / RATE, 0.001)
    u = np.clip((t - 10.1 / a) / 60, 0, 1)
    source = np.cumsum(a + (b - a) * u * u * (3 - 2 * u)) * 0.001
    for expected in np.interp(beats, source, t):
        j = round(expected * RATE)
        peak = np.max(abs(out[j - 1600 : j + 1600, 0]))
        assert peak > 0.25, expected
    for i in (4, 18, 35, 56, 73):
        power = abs(np.fft.rfft(out[i * RATE : (i + 1) * RATE, 1]))
        assert abs(np.argmax(power) - 550) <= 2
    # No silent holes at the internal crossfades.
    tone = out[: len(out) // 2205 * 2205, 1].reshape(-1, 2205)
    assert np.min(np.sqrt(np.mean(tone**2, axis=1))) > 0.035


def test_lab_preset_bank_renders_unique_verified_previews(tmp_path):
    """Run the player's complete bank through the same AAC path as the worker."""
    import json
    import tempfile

    from dj_collection_set_builder.mix_lab import compile_lab

    rows = sources(tmp_path)[:2]
    bank = json.loads(subprocess.check_output([
        "node", "--input-type=module", "-e",
        "import {collections} from './packages/web-player/src/lab-recipes.js';"
        "console.log(JSON.stringify(Object.values(collections).map(g=>g.map(p=>p.settings))))",
    ], cwd=Path(__file__).parents[1]))
    hashes = set()
    for group in bank:
        _, previews = compile_lab(rows, group)
        for preview in previews:
            with tempfile.TemporaryDirectory(dir=tmp_path) as folder:
                result = render_hls(tmp_path, preview, Path(folder) / "output")
                assert result["measurements"]["aac"]["true_peak"] <= -1
                assert abs(result["duration_s"] - preview["duration_s"]) <= .08
                digest = result["hashes"]["mix.m4a"]
                assert digest not in hashes, preview["plan"]["recipe"]
                hashes.add(digest)
    assert len(hashes) == len(bank) * 3

def test_ranked_set_uses_distinct_insert_chains_and_supports_local_edits(tmp_path):
    from dj_collection_set_builder.mix_lab import compile_lab

    rows = sources(tmp_path)
    rows[1]["key"]["camelot"] = "9B"
    compiled = compile_sections(rows, ranked=True)
    profiles = [bytes([168, 168]) * 700 for _ in rows]
    balance(compiled, rows, profiles)
    plan = compiled["plan"]
    # A sweep on both sides of the middle track must address separate filters.
    for i, join in enumerate(plan["transitions"]):
        _, previews = compile_lab(rows[i:i+2])
        assert "upper_cut_db" not in join
        assert join["recipe_name"] == "High sweep"
        assert join["recipe_name"] == previews[0]["plan"]["transitions"][0]["recipe_name"]
    result = render_hls(tmp_path, compiled, tmp_path / "ranked")
    assert result["measurements"]["aac"]["true_peak"] <= -1
    assert abs(result["duration_s"] - plan["estimated_duration_s"]) < 0.06
    cut = revise(plan, rows, 1, {"fadeBars": 2})
    balance(cut, rows[:2], profiles[:2])
    assert "upper_cut_db" in cut["plan"]["transitions"][0]
    assert "recipe_name" not in cut["plan"]["transitions"][0]
    assert cut["plan"]["transitions"][1] == plan["transitions"][1]
    parent = tmp_path / "ranked/mix.m4a"
    render_edit(tmp_path, parent, cut, tmp_path / "edited")
    old, new = hashes(parent), hashes(tmp_path / "edited/mix.m4a")
    assert old[:cut["first"]] == new[:cut["first"]]
    assert old[cut["last"]:] == new[cut["last"]+cut["shift"]:]

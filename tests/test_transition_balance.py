"""Measure the delivered AAC before, during and after synthetic handoffs."""

import base64
from copy import deepcopy
from hashlib import sha256
import subprocess

import pytest

from deploy.serverless.mix.track_levels import measure, parse_levels
from dj_collection_set_builder.section_hls import parse_loudness, render_hls
from dj_collection_set_builder.transition_balance import balance


def scan(path, duration):
    log = subprocess.run([
        "ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-i", str(path),
        "-af", "aresample=48000,asetpts=N/SR/TB,ebur128=peak=true:framelog=info",
        "-f", "null", "-",
    ], check=True, capture_output=True).stderr
    return parse_loudness(log.decode()), base64.b64decode(parse_levels(log, duration))


def source(path, hz, step, silence=False):
    file = path / "tone.mp3"
    # The two halves differ by 6 dB. The outgoing deck ends on its loud
    # half and the incoming deck begins on its quiet half.
    gain = "volume='if(lt(t,24),1,2)':eval=frame" if step else "volume=2"
    if silence:
        gain = ("volume='if(lt(t,41),2,0)':eval=frame" if hz == 800
                else "volume='if(lt(t,6),0,2)':eval=frame")
    subprocess.run([
        "ffmpeg", "-loglevel", "error", "-f", "lavfi", "-i", f"sine=f={hz}:d=48",
        "-af", gain, "-ac", "2", str(file),
    ], check=True)
    digest = sha256(file.read_bytes()).hexdigest()
    file = file.rename(path / (digest + ".mp3"))
    loudness, _ = scan(file, 48)
    profile = base64.b64decode(measure(file, 48, 15))
    row = dict(id=digest, loudness=dict(integrated_lufs=loudness["integrated"],
                                      true_peak_dbtp=loudness["true_peak"]))
    segment = dict(track_id=digest, start_s=0, end_s=48, source_bpm=120,
                   target_bpm=120, gain_db=-16 - loudness["integrated"])
    return row, segment, profile


@pytest.mark.parametrize("case", ["step", "held", "free", "bass", "silence"])
def test_delivered_handoff_and_solo_dynamics(tmp_path, case):
    tones = (55, 65) if case == "bass" else (800, 1000)
    rows, segments, profiles = zip(*(source(tmp_path, hz, case == "step", case == "silence")
                                     for hz in tones))
    join = dict(style="section_eq_v1", duration_bars=8, overlap_s=16, swap_s=8,
                ramp_s=.12, hold_s=14, attack_s=.04)
    if case == "free":
        join.update(style="section_free_v1", entry_s=7, hold_s=7, exit_s=9, attack_s=2)
    old = dict(plan=dict(engine="section-eq-v1", segments=segments, transitions=[join]),
               warnings=[], duration_s=80)
    new = deepcopy(old)
    balance(new, rows, profiles)
    for name, compiled in [("original", old), ("balanced", new)]:
        out = tmp_path / name
        result = render_hls(tmp_path, compiled, out)
        assert result["measurements"]["aac"]["true_peak"] <= -1
        _, frames = scan(out / "mix.m4a", 80)
        # 400 ms windows ending at the given times, including the center
        # of the free fade and the last half second of the held blend.
        def level(t):
            return frames[2 * round(t * 10) - 2] / 2 - 100

        before, after = level(30), level(50)
        middle = [level(t) for t in (34, 38, 40.2, 43, 45.8, 47.2)]
        print(name, before, middle, after, "solo changes", before - level(10), level(70) - after)
        if case == "step":
            assert before - level(10) == pytest.approx(6, abs=.5)
            assert level(70) - after == pytest.approx(6, abs=.5)
            if name == "original":
                assert before - after >= 5.5
            else:
                assert abs(before - after) <= 1.5
                assert max(middle) <= before + .5
                assert min(middle) >= after - .5
        elif case == "bass":
            # Keep the deliberate 120 ms low-band handoff, and leave
            # the active bass alone on both sides of that swap.
            if name == "original":
                bass = middle
            else:
                assert middle == pytest.approx(bass, abs=.5)
        elif name == "original":
            assert abs(middle[2] - before) >= 2.5
        else:
            assert max(abs(v - before) for v in middle + [after]) <= .5

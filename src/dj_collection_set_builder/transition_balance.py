"""Use the source meters once, before the first packet of a DJ mix.

A deck has one trim, shared by both of its transitions. Only the overlap
envelopes move during playback. Edits must keep the parent trims at the splice.
"""

import hashlib
import json
from math import isfinite, log10
from statistics import median

from .section_mix import RATE, speed


def _reading(profile, center, *, momentary=False):
    # Each pair ends a 400 ms and a 3 s window. Sample by window center.
    width = 4 if momentary else 30
    tick = round(center * 10 + width / 2)
    if not profile or tick < width or 2 * tick > len(profile):
        return None
    code = profile[2 * tick - (2 if momentary else 1)]
    return None if code == 255 else code / 2 - 100  # silence stays at the floor


def _position(segment, overlap, elapsed, incoming):
    """Map a blend time back to the source, including an isolated edit's loop."""
    if incoming:
        pos = segment["start_s"] + elapsed * speed(segment)
    else:
        pos = segment["end_s"] - (overlap - elapsed) * speed(segment.get("tempo_ramp", segment))
    for loop in segment.get("loops", ()):
        length = loop["length_s"]
        extra = length * loop["repeats"]
        if not incoming:
            pos += extra
        offset = pos - loop["start_s"]
        if offset >= length:
            pos -= min(int(offset / length) * length, extra)
    return pos


def _passage(segment, join, incoming, profile, integrated):
    # Sample the portion where this deck leads, before the handoff for A
    # and after it for B. Stay inside the steady-rate overlap handles.
    overlap = join["overlap_s"]
    start, stop = (join["swap_s"], overlap) if incoming else (0, join["swap_s"])
    if incoming:
        start = max(start, stop - 10)
    else:
        stop = min(stop, start + 10)
    if stop - start < 4:
        return None
    levels = []
    for i in range(16):
        # Allow space either side for the full three-second measurement.
        elapsed = start + 1.7 + (stop - start - 3.4) * i / 15
        level = _reading(profile, _position(segment, overlap, elapsed, incoming))
        if level is not None:
            levels.append(level)
    if len(levels) < 12:
        return None
    level = median(levels)
    # Leave a breakdown, fade to silence or isolated loud hit alone.
    if abs(level - integrated) > 6:
        return None
    return level + segment["gain_db"]


def _trims(plan, rows, profiles):
    segments = plan["segments"]
    edges = [[] for _ in segments]
    for i, join in enumerate(plan["transitions"]):
        a, b = (
            _passage(segments[k], join, k != i, profiles[k], rows[k]["loudness"]["integrated_lufs"])
            for k in (i, i + 1)
        )
        if a is None or b is None:
            continue
        # Keep an already good join in the solve so adjusting the next
        # transition cannot pull the shared deck away unchecked.
        gap = b - a if abs(a - b) >= 0.75 else 0
        edges[i].append((i + 1, gap))
        edges[i + 1].append((i, -gap))

    bounds = []
    for segment, row in zip(segments, rows):
        base = segment["gain_db"]
        peak = row["loudness"].get("true_peak_dbtp")
        # Never spend more pre-master headroom than the measured source has.
        headroom = max(0, -peak - base) if isinstance(peak, (int, float)) and isfinite(peak) else 0
        bounds.append((max(-3, -24 - base), min(3, 6 - base, headroom)))

    # Bounded least squares. Minimize squared handoff gaps plus a penalty
    # of 0.5 * sum(trim_delta**2) to anchor the set to integrated loudness.
    # Each simultaneous sweep contracts by at least 20% (at most two neighbors).
    changes = [0.0] * len(segments)
    for _ in range(48):
        changes = [
            min(high, max(low, sum(changes[j] + gap for j, gap in neighbors) / (0.5 + len(neighbors))))
            for neighbors, (low, high) in zip(edges, bounds)
        ]
    for segment, delta in zip(segments, changes):
        segment["gain_db"] = round(segment["gain_db"] + delta, 4)


def _envelope(join, pair, profiles):
    if join["style"] == "section_free_v1":
        # Use equal power only for complementary faders. Respect an explicit
        # edit that makes the outgoing fade longer than the incoming fade.
        join.pop("curve", None)
        if (abs(join["entry_s"] - join["hold_s"]) < 1 / RATE
                and abs(join["entry_s"] + join["attack_s"] - join["exit_s"]) < 1 / RATE):
            join["curve"] = "qsin"
        return

    # Short switches and three-band exchanges already close a channel or
    # isolate the upper bands. A second cut would duck solo material.
    if "entry_s" in join or "band_s" in join:
        return

    # Both upper bands are held open. Estimate the relative power of the
    # quieter deck at simultaneous instants, without reacting to individual beats.
    overlap = join["overlap_s"]
    differences = []
    join.pop("upper_start_s", None)
    join.pop("upper_end_s", None)
    # The shorter meter locates silence boundaries without smearing an
    # onset over three seconds. Only a single median controls the depth.
    for tick in range(3, int(10 * join["hold_s"])):
        a, b = (
            _reading(profile, _position(segment, overlap, tick / 10, incoming), momentary=True)
            for incoming, (segment, profile) in enumerate(zip(pair, profiles))
        )
        if a is not None and b is not None and max(a, b) > -100:
            gap = (a + pair[0]["gain_db"]) - (b + pair[1]["gain_db"])
            differences.append((tick / 10, gap))

    # A near-silent intro or tail must not duck the audible deck for bars.
    # Move at most the two shoulders of the envelope, never chase individual hits.
    shared = [(t, gap) for t, gap in differences if abs(gap) < 10]
    if shared:
        first, last = shared[0][0], shared[-1][0]
        if first >= 2 and all(gap >= 10 for t, gap in differences if t < first):
            join["upper_start_s"] = first
        if last <= join["hold_s"] - 2 and all(gap <= -10 for t, gap in differences if t > last):
            join["upper_end_s"] = max(first, last - 0.2)
    if not differences:
        cut = 2  # modest fixed reserve if the meters are unavailable
    else:
        gap = median(abs(gap) for _, gap in shared or differences)
        # Relative to the louder deck, summed power is 1 + quieter/louder.
        cut = 10 * log10(1 + 10 ** (-gap / 10))
    join["upper_cut_db"] = round(cut, 3)


def balance(compiled, rows, profiles):
    """Finalize a render-ordered plan in place. Curves never enter the saved plan."""
    plan = compiled["plan"]
    window = compiled.get("window")
    if window is None:
        plan["balance_version"] = 1
        _trims(plan, rows, profiles)
        window = plan
    elif plan.get("balance_version") != 1:
        return  # A revision of a recording made before transition balancing.
    # splice_window shares its single join with the saved plan.
    for i, join in enumerate(window["transitions"]):
        _envelope(join, window["segments"][i:i + 2], profiles[i:i + 2])
    compiled["key"] = hashlib.sha256(
        json.dumps(plan, sort_keys=True, allow_nan=False).encode()
    ).hexdigest()

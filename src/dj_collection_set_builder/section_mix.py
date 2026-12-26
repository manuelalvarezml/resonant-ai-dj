"""Compile section-aware, fixed-order mixes from frozen analysis, without inference."""

from __future__ import annotations

from bisect import bisect_left
import hashlib
import json
from math import ceil, isfinite
from statistics import median

VERSION = "section-eq-v1"
RATE = 44100
LIGHT = {"intro", "outro", "inst", "break"}


def _tempo(row):
    """Median 64-beat spans reject isolated extra detections and 20 ms rounding."""
    beats = row["beats_s"]
    bpm = row["bpm"]
    spans = [
        b - a
        for a, b in zip(beats, beats[64:])
        if b > a and abs(3840 / (b - a) / bpm - 1) < 0.06
    ]
    return 3840 / median(spans) if len(spans) >= 16 else bpm


def _targets(bpms):
    """A single continuous playback tempo per compatible run, at most 7% stretch."""
    i = 0
    while i < len(bpms):
        j = i + 1
        low, high = bpms[i] * 0.93, bpms[i] * 1.07
        while j < len(bpms):
            lo, hi = max(low, bpms[j] * 0.93), min(high, bpms[j] * 1.07)
            if lo > hi:
                break
            low, high = lo, hi
            j += 1
        target = max(low, min(median(bpms[i:j]), high))
        yield from [target] * (j - i)
        i = j


def _nearest(grid, t):
    i = bisect_left(grid, t)
    return min(grid[max(0, i - 1) : i + 1], key=lambda x: abs(x - t))


def _windows(row, limit, bpm, bars, incoming):
    """Check the actual section-local grid, including phase throughout the blend.

    Extra half-bar markers are harmless when the expected four-beat pulses
    are independently present. Never infer a full grid from tempo alone.
    """
    beats, down = row["beats_s"], row["downbeats_s"]
    if not beats or not down:
        return []
    period = 60 / bpm
    span = 4 * bars * period
    candidates = []
    for section in row["sections"]:
        label = section["label"]
        if label in ("start", "end"):
            continue
        cue = _nearest(down, section["start"])
        miss = abs(cue - section["start"])
        if miss > period * 2.1 or cue + span > limit or cue < 0:
            continue
        if cue + span > limit * 0.48 if incoming else cue < limit * 0.52:
            continue
        errors = []
        for k in range(bars * 4):
            expected = cue + k * period
            errors.append(_nearest(beats, expected) - expected)
        strong = sum(
            abs(_nearest(down, cue + k * 4 * period) - (cue + k * 4 * period)) < 0.065
            for k in range(bars)
        )
        if (
            strong < bars * 0.8
            or sum(abs(e) < 0.05 for e in errors) < len(errors) * 0.95
        ):
            continue
        lost = cue if incoming else limit - cue - span
        score = lost / limit * 5 + 0.4 * miss / period + (0 if label in LIGHT else 0.28)
        candidates.append((score, cue, label, errors))
    return candidates


def _compatible(a, b):
    if not a or not b:
        return False
    return a[:-1] == b[:-1] or (
        a[-1] == b[-1] and (int(a[:-1]) - int(b[:-1])) % 12 in (1, 11)
    )


def phrase_samples(bars, tempo):
    return ceil(bars * 240 * RATE / tempo)


def _join(left, right, limits, bpm, targets, room):
    options = []
    compatible = _compatible(*(t["key"].get("camelot") for t in (left, right)))
    if targets[0] == targets[1] and all(
        r >= limit / rate * 0.48
        for r, limit, rate in zip(room, limits, [t / b for t, b in zip(targets, bpm)])
    ):
        for bars in (32, 16, 8):
            exits = _windows(left, limits[0], bpm[0], bars, False)
            entries = _windows(right, limits[1], bpm[1], bars, True)
            for sa, a, la, ea in exits:
                for sb, b, lb, eb in entries:
                    drift = sorted(
                        abs(x * bpm[0] - y * bpm[1]) / targets[0]
                        for x, y in zip(ea, eb)
                    )
                    p95 = drift[int(0.95 * (len(drift) - 1))]
                    if p95 > 0.06 or max(drift) > 0.125:
                        continue
                    dense = la not in LIGHT and lb not in LIGHT
                    penalty = (0.65 if compatible else 1.15) if dense else 0
                    score = sa + sb + penalty + 6 * p95
                    bar = 240 / targets[0]
                    transition = dict(
                        style="section_eq_v1",
                        duration_bars=bars,
                        overlap_s=phrase_samples(bars, targets[0]) / RATE,
                        swap_s=bars * bar / 2,
                        hold_s=bars * bar * 7 / 8,
                        attack_s=0.04,
                        ramp_s=0.12,
                        drift_p95_s=p95,
                        outgoing_section=la,
                        incoming_section=lb,
                    )
                    options.append((score, a + bars * 240 / bpm[0], b, transition))
            # Length is a strict priority. Score only musically valid peers.
            if options:
                return min(options, key=lambda x: x[0])[1:]
    # Without phase lock, count on the slower deck so both decks play at
    # least the stated number of bars. Reserve the middle for adjacent joins.
    rates = [t / b for t, b in zip(targets, bpm)]
    available = min(room)
    for bars in (16, 8):
        duration = phrase_samples(bars, min(targets)) / RATE
        if duration <= available:
            break
    else:
        raise ValueError("These excerpts cannot fit an eight-bar transition.")

    def cue(t, limit, rate, incoming):
        span = duration * rate
        points = [
            s["start"] for s in t["sections"] if s["label"] not in ("start", "end")
        ]
        if t["downbeats_s"]:
            points = [_nearest(t["downbeats_s"], p) for p in points]
        if incoming:
            return min(
                (p for p in points if 0 <= p <= room[1] * rate - span), default=0
            )
        return max(
            (p for p in points if limit - room[0] * rate <= p <= limit - span),
            default=limit - span,
        )

    a = cue(left, limits[0], rates[0], False)
    b = cue(right, limits[1], rates[1], True)
    return (
        a + duration * rates[0],
        b,
        dict(
            style="section_free_v1",
            duration_bars=bars,
            overlap_s=duration,
            swap_s=0.5 * duration,
            hold_s=0.625 * duration,
            ramp_s=0.12,
            attack_s=duration * 0.25,
        ),
    )


def compile_sections(rows):
    ids = [t["id"] for t in rows]
    if not 2 <= len(rows) <= 10 or len(set(ids)) != len(rows):
        raise ValueError("Expected 2 to 10 distinct tracks")
    if any(
        not t["sections"]
        or not isfinite(t["duration_s"])
        or t["duration_s"] < 10
        or not isfinite(t["bpm"])
        or t["bpm"] <= 0
        for t in rows
    ):
        raise ValueError("Invalid library evidence")
    bpms = list(map(_tempo, rows))
    targets = list(_targets(bpms))
    rates = [t / b for t, b in zip(targets, bpms)]
    lengths = [t["duration_s"] / r for t, r in zip(rows, rates)]
    warnings = []
    cap = max(lengths)
    if sum(lengths) > 3599:
        lo, hi = 0, cap
        for _ in range(40):
            cap = (lo + hi) / 2
            if sum(min(x, cap) for x in lengths) > 3599:
                hi = cap
            else:
                lo = cap
        cap = lo
        warnings.append("Shorter excerpts keep all selected tracks within one hour.")
    limits = [min(t["duration_s"], cap * r) for t, r in zip(rows, rates)]
    # Middle tracks need space for two independent blends and a solo interval.
    # Only relax the half-track limit when an eight-bar floor needs more space.
    minimum = [
        phrase_samples(8, min(a, b)) / RATE for a, b in zip(targets, targets[1:])
    ]
    starts, ends, joins = [0.0], [], []
    for i, (left, right) in enumerate(zip(rows, rows[1:])):
        room = []
        for k, other in (
            (i, minimum[i - 1] if i else 0),
            (i + 1, minimum[i + 1] if i + 1 < len(minimum) else 0),
        ):
            length = limits[k] / rates[k]
            room.append(min(length - other - 1.1, max(0.48 * length, minimum[i])))
        if min(room) < minimum[i]:
            raise ValueError("These excerpts cannot fit an eight-bar transition.")
        end, start, join = _join(
            left, right, limits[i : i + 2], bpms[i : i + 2], targets[i : i + 2], room
        )
        if join["duration_bars"] not in (8, 16, 32) or round(
            join["overlap_s"] * RATE
        ) < phrase_samples(8, min(targets[i : i + 2])):
            raise ValueError("Transition would be shorter than eight bars")
        if join["style"] == "section_free_v1":
            warnings.append(
                f"Transition {i + 1} uses a {join['duration_bars']}-bar EQ blend without beat sync. A shared tempo or reliable beat alignment was unavailable."
            )
        ends.append(end)
        starts.append(start)
        joins.append(join)
    ends.append(limits[-1])
    segments = []
    duration = 0
    for i, t in enumerate(rows):
        gain = -16 - t["loudness"]["integrated_lufs"]
        length = round((ends[i] - starts[i]) / rates[i] * RATE)
        head = round(joins[i - 1]["overlap_s"] * RATE) if i else 0
        tail = round(joins[i]["overlap_s"] * RATE) if i < len(joins) else 0
        if (
            not 0 <= starts[i] < ends[i] <= limits[i] + 1e-6
            or length < head + tail + RATE
            or not isfinite(gain)
            or abs(rates[i] - 1) > 0.070001
        ):
            raise ValueError("Invalid or overlapping cue windows")
        duration += length - head
        segments.append(
            dict(
                track_id=t["id"],
                start_s=starts[i],
                end_s=ends[i],
                source_bpm=bpms[i],
                target_bpm=targets[i],
                gain_db=max(-24, min(6, gain)),
            )
        )
    if duration > 3600 * RATE:
        raise ValueError("Mix exceeds one hour")
    plan = dict(
        engine=VERSION,
        segments=segments,
        transitions=joins,
        estimated_duration_s=duration / RATE,
    )
    key = hashlib.sha256(
        json.dumps(plan, sort_keys=True, allow_nan=False).encode()
    ).hexdigest()
    return dict(key=key, duration_s=duration / RATE, plan=plan, warnings=warnings)

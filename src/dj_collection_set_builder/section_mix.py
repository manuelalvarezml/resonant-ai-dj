"""Compile section-aware, tempo-matched mixes from frozen analysis, without inference."""

from __future__ import annotations

import hashlib
import json
from bisect import bisect_left
from functools import lru_cache
from math import ceil, isfinite, log
from statistics import median
from typing import NamedTuple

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


def _common(bpms):
    low, high = max(bpms) * 0.93, min(bpms) * 1.07
    if low <= high:
        return max(low, min(median(bpms), high))


def _nearest(grid, t):
    i = bisect_left(grid, t)
    return min(grid[max(0, i - 1) : i + 1], key=lambda x: abs(x - t))


def _errors(row, cue, period, bars):
    """Require measured beats and four-beat bars throughout the whole phrase."""
    beats, down = row["beats_s"], row["downbeats_s"]
    pulses = [cue + k * period for k in range(bars * 4)]
    errors = [_nearest(beats, t) - t for t in pulses]
    strong = sum(abs(_nearest(down, t) - t) < 0.065 for t in pulses[::4])
    if (
        strong >= bars * 0.8
        and sum(abs(e) < 0.05 for e in errors) >= len(errors) * 0.95
    ):
        return errors


def _windows(row, limit, bpm, bars, incoming, local=False):
    """Prefer section boundaries. Rescue drifting tracks at measured downbeats.

    Fit the local period through the cue, without moving the first beat.
    Test the fit against the original detections, never a generated grid.
    """
    beats, down = row["beats_s"], row["downbeats_s"]
    sections = [s for s in row["sections"] if s["label"] not in ("start", "end")]
    if not beats or not down or not sections:
        return []
    cues = down if local else {_nearest(down, s["start"]) for s in sections}
    count = bars * 4
    candidates = []
    for cue in sorted(cues):
        if (
            cue < 0
            or (incoming and cue > limit * 0.48)
            or (not incoming and cue < limit * 0.52)
        ):
            continue
        section = min(sections, key=lambda s: abs(cue - s["start"]))
        miss = abs(cue - section["start"])
        period = 60 / bpm
        if local:
            i = bisect_left(beats, cue - 0.05)
            phrase = beats[i : i + count]
            if len(phrase) < count or abs(phrase[0] - cue) > 0.05:
                continue
            period = sum(k * (v - cue) for k, v in enumerate(phrase)) / sum(
                k * k for k in range(count)
            )
            if period <= 0 or abs(60 / period / bpm - 1) > 0.07:
                continue
            section = next(
                (s for s in reversed(sections) if s["start"] <= cue + 0.065), section
            )
        elif miss > period * 2.1:
            continue
        span = count * period
        if cue + span > limit * (0.48 if incoming else 1):
            continue
        errors = _errors(row, cue, period, bars)
        if not errors:
            continue
        lost = cue if incoming else limit - cue - span
        label = section["label"]
        score = (
            lost / limit * 5
            + 0.4 * min(3, miss / period)
            + (0 if label in LIGHT else 0.28)
        )
        candidates.append((score, cue, label, errors, 60 / period if local else bpm))
    # Bound pair scoring on dense grids. Keep exact section candidates first.
    return sorted(candidates)[:12] if local else candidates


def _compatible(a, b):
    if not a or not b:
        return False
    return a[:-1] == b[:-1] or (
        a[-1] == b[-1] and (int(a[:-1]) - int(b[:-1])) % 12 in (1, 11)
    )


def phrase_samples(bars, tempo):
    return ceil(bars * 240 * RATE / tempo)


class Edge(NamedTuple):
    end: float
    start: float
    transition: dict
    outgoing: tuple[float, float]  # measured source BPM, rendered BPM
    incoming: tuple[float, float]


def _match(left, right, windows, preferred, max_bars):
    compatible = _compatible(*(t["key"].get("camelot") for t in (left, right)))
    # Reserve timing headroom for the stretcher and codec. Only use the
    # wider historical tolerance if no tighter measured phrase fits.
    backup = None
    for local in (False, True):
        for bars in (32, 16, 8):
            if bars > max_bars:
                continue
            exits = windows(left["id"], bars, False, local)
            entries = windows(right["id"], bars, True, local)
            options = []
            for sa, a, la, ea, ba in exits:
                for sb, b, lb, eb, bb in entries:
                    target = _common([ba, bb])
                    if target is None:
                        continue
                    if preferred and all(
                        abs(preferred / v - 1) <= 0.0700001 for v in (ba, bb)
                    ):
                        target = preferred
                    drift = sorted(
                        abs(x * ba - y * bb) / target for x, y in zip(ea, eb)
                    )
                    p95 = drift[int(0.95 * (len(drift) - 1))]
                    if p95 > 0.06 or max(drift) > 0.125:
                        continue
                    dense = la not in LIGHT and lb not in LIGHT
                    penalty = (0.65 if compatible else 1.15) if dense else 0
                    score = sa + sb + penalty + 6 * p95
                    bar = 240 / target
                    transition = dict(
                        style="section_eq_v1",
                        duration_bars=bars,
                        overlap_s=phrase_samples(bars, target) / RATE,
                        swap_s=bars * bar / 2,
                        hold_s=bars * bar * 7 / 8,
                        attack_s=0.04,
                        ramp_s=0.12,
                        drift_p95_s=p95,
                        drift_max_s=max(drift),
                        local_grid=local,
                        outgoing_section=la,
                        incoming_section=lb,
                    )
                    options.append(
                        (
                            score,
                            a + bars * 240 / ba,
                            b,
                            transition,
                            (ba, target),
                            (bb, target),
                        )
                    )
            if options:
                precise = [
                    x
                    for x in options
                    if x[3]["drift_p95_s"] <= 0.030 and x[3]["drift_max_s"] <= 0.080
                ]
                if precise:
                    return Edge(*min(precise, key=lambda x: x[0])[1:])
                if not backup:
                    backup = Edge(*min(options, key=lambda x: x[0])[1:])
    return backup


def _free(rows, limits, bpms, preferred, max_bars):
    # Keep the nearest safe clocks even when the phase test fails. Only
    # expose both rhythms together for one bar around the bass exchange.
    target = preferred or _common(bpms)
    targets = [target or (b * (1.07 if b == min(bpms) else 0.93)) for b in bpms]
    rates = [t / b for t, b in zip(targets, bpms)]
    for bars in (16, 8):
        duration = phrase_samples(bars, min(targets)) / RATE
        spans = [duration * r for r in rates]
        if bars <= max_bars and all(
            span <= max(limit * 0.48, limit - 1.1 * rate if bars == 8 else 0)
            for span, limit, rate in zip(spans, limits, rates)
        ):
            break
    else:
        return None

    def cue(row, limit, span, incoming):
        points = [
            s["start"] for s in row["sections"] if s["label"] not in ("start", "end")
        ]
        if row["downbeats_s"]:
            points = [_nearest(row["downbeats_s"], p) for p in points]
        if incoming:
            return min((p for p in points if 0 <= p <= limit * 0.48 - span), default=0)
        return max(
            (p for p in points if limit * 0.52 <= p <= limit - span),
            default=limit - span,
        )

    a, b = (
        cue(t, limit, span, i == 1)
        for i, (t, limit, span) in enumerate(zip(rows, limits, spans))
    )
    half, bar = duration / 2, duration / bars
    join = dict(
        style="section_free_v1",
        duration_bars=bars,
        overlap_s=duration,
        swap_s=half,
        ramp_s=0.12,
        entry_s=half - bar / 2,
        attack_s=bar,
        hold_s=half - bar / 2,
        exit_s=half + bar / 2,
        reason="phase" if target else "tempo",
    )
    return Edge(a + spans[0], b, join, *zip(bpms, targets))


def _order(bpms, pair, fits=None):
    """Shortest path visiting every selection once. Prefer sync, then small jumps."""
    n = len(bpms)
    original = tuple(range(n))
    if (
        n == 2
        or not fits
        and all(
            (p := pair(i, i + 1)) and p.transition["style"] == "section_eq_v1"
            for i in range(n - 1)
        )
    ):
        return original
    # At most ten tracks. In the constrained retry remember the previous
    # track too, since ramp feasibility depends on both adjacent blends.
    paths = {(1 << i, None, i): (0, 0, 0.0, abs(i), (i,)) for i in range(n)}
    for k in range(1, n):
        following = {}
        for (mask, previous, i), (missed, gaps, travel, moves, path) in paths.items():
            for j in range(n):
                if mask & (1 << j):
                    continue
                edge = pair(i, j)
                if not edge or (
                    fits and previous is not None and not fits(previous, i, j)
                ):
                    continue
                key = mask | (1 << j), i if fits else None, j
                score = (
                    missed + (edge.transition["style"] == "section_free_v1"),
                    gaps + (edge.transition.get("reason") == "tempo"),
                    travel + round(log(bpms[i] / bpms[j]) ** 2, 9),
                    moves + abs(k - j),
                    path + (j,),
                )
                if key not in following or score < following[key]:
                    following[key] = score
        paths = following
    if not paths:
        raise ValueError("These excerpts cannot fit an eight-bar transition.")
    best = min(paths.values())
    old = [pair(i, i + 1) for i in range(n - 1)]
    if not fits and all(old):
        cost = (
            sum(p.transition["style"] == "section_free_v1" for p in old),
            sum(p.transition.get("reason") == "tempo" for p in old),
        )
        # Preserve the selection order on ties unless large tempo gaps
        # remain and moving tracks substantially reduces the jumps.
        travel = sum(log(a / b) ** 2 for a, b in zip(bpms, bpms[1:]))
        if cost == best[:2] and (not cost[1] or best[2] >= 0.8 * travel):
            return original
    return best[-1]


def speed(clock):
    return clock["target_bpm"] / clock["source_bpm"]


def duration_s(segment):
    """Integrate a symmetric rate glide between two constant-rate handles."""
    start, end = segment["start_s"], segment["end_s"]
    ramp = segment.get("tempo_ramp")
    a = speed(segment)
    if not ramp:
        return (end - start) / a
    first, last, b = ramp["start_s"], ramp["end_s"], speed(ramp)
    if not start <= first < last <= end or max(abs(a - 1), abs(b - 1)) > 0.070001:
        raise ValueError("Invalid tempo ramp")
    return (first - start) / a + 2 * (last - first) / (a + b) + (end - last) / b


def ramp_points(segment, beats):
    """Integrate the smoothstep rate on the output clock, between attacks.

    Each interior point may move by at most 70 ms to keep the stretch
    crossfade off a measured beat. Absolute source cues survive later edits.
    """
    ramp = segment["tempo_ramp"]
    a, b = speed(segment), speed(ramp)
    first, last = ramp["start_s"], ramp["end_s"]
    length = 2 * (last - first) / (a + b)
    # Peak derivative of smoothstep is 1.5. Reserve space for the nudges.
    count = max(4, ceil(360 * abs(b - a)))
    points = []

    def point(x):
        position = first + length * (a * x + (b - a) * (x**3 - x**4 / 2))
        return position, length * x

    for k in range(count + 1):
        x = k / count
        pos, t = point(x)
        if beats and k not in (0, count) and abs(_nearest(beats, pos) - pos) < 0.055:
            pos, t = max(
                (point(x - 0.07 / length), point(x + 0.07 / length)),
                key=lambda p: abs(_nearest(beats, p[0]) - p[0]),
            )
        points.append((pos, t))
    return points


def _assemble(rows, limits, order, edges):
    joins = [e.transition for e in edges]
    segments, duration = [], 0
    for i, index in enumerate(order):
        row = rows[index]
        start = edges[i - 1].start if i else 0.0
        end = edges[i].end if i < len(edges) else limits[index]
        entry = edges[i - 1].incoming if i else edges[0].outgoing
        exit = edges[i].outgoing if i < len(edges) else entry
        gain = -16 - row["loudness"]["integrated_lufs"]
        if not isfinite(gain) or not 0 <= start < end <= limits[index] + 1e-6:
            raise ValueError("Invalid segment bounds or gain")
        s = dict(
            track_id=row["id"],
            start_s=start,
            end_s=end,
            source_bpm=entry[0],
            target_bpm=entry[1],
            gain_db=max(-24, min(6, gain)),
        )
        head = joins[i - 1]["overlap_s"] if i else 0
        tail = joins[i]["overlap_s"] if i < len(joins) else 0
        if entry != exit:
            # Both overlaps and the edit handles stay at exactly constant speed.
            a, b = speed(s), exit[1] / exit[0]
            first, last = start + (head + 1) * a, end - (tail + 1) * b
            beats = row["beats_s"]
            if beats:
                if abs(_nearest(beats, first) - first) < 0.055:
                    first += 0.12
                if abs(_nearest(beats, last) - last) < 0.055:
                    last -= 0.12
            solo = 2 * (last - first) / (a + b)
            if solo < max(4, 300 * abs(b - a)):
                return None
            s["tempo_ramp"] = dict(
                start_s=first, end_s=last, source_bpm=exit[0], target_bpm=exit[1]
            )
            s["tempo_ramp"]["points"] = ramp_points(s, beats)
        length = round(duration_s(s) * RATE)
        if length < round(head * RATE) + round(tail * RATE) + RATE:
            return None
        duration += length - round(head * RATE)
        segments.append(s)
    if duration > 3600 * RATE:
        raise ValueError("Mix exceeds one hour")
    return dict(
        engine=VERSION,
        segments=segments,
        transitions=joins,
        estimated_duration_s=duration / RATE,
    )


def compile_sections(rows, *, ranked=False):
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
    preferred = _common(bpms)
    limits = [t["duration_s"] for t in rows]
    warnings = []
    # Budget against the slowest possible rate, regardless of the final order.
    if sum(limits) > 3599 * 0.93:
        lo, hi = 0, max(limits)
        for _ in range(40):
            cap = (lo + hi) / 2
            if sum(min(x, cap) for x in limits) > 3599 * 0.93:
                hi = cap
            else:
                lo = cap
        limits = [min(x, lo) for x in limits]
        warnings.append("Shorter excerpts keep all selected tracks within one hour.")

    @lru_cache(None)
    def windows(key, bars, incoming, local):
        i = ids.index(key)
        return _windows(rows[i], limits[i], bpms[i], bars, incoming, local)

    @lru_cache(None)
    def pair(i, j, max_bars=32):
        # Even the most favorable local period (7%) and stretch (7%)
        # cannot close a larger gap. Avoid fitting hundreds of impossible cues.
        match = None
        if max(bpms[i], bpms[j]) / min(bpms[i], bpms[j]) <= (1.07 / 0.93) ** 2:
            match = _match(rows[i], rows[j], windows, preferred, max_bars)
        return match or _free(
            (rows[i], rows[j]),
            (limits[i], limits[j]),
            (bpms[i], bpms[j]),
            preferred,
            max_bars,
        )

    original = tuple(range(len(rows)))
    order = _order(bpms, pair)
    plan = None
    for candidate in dict.fromkeys((order, original)):
        for bars in (32, 16, 8):
            edges = [pair(i, j, bars) for i, j in zip(candidate, candidate[1:])]
            if all(edges):
                plan = _assemble(rows, limits, candidate, edges)
            if plan:
                break
        if plan:
            break
    if not plan and len(rows) > 2:
        # A short track can fit one blend at the end of a set, but lack
        # space for two plus a gentle rate change. Search feasible paths.
        def short(i, j):
            return pair(i, j, 8)

        @lru_cache(None)
        def fits(i, j, k):
            return (
                _assemble(rows, limits, (i, j, k), [short(i, j), short(j, k)])
                is not None
            )

        candidate = _order(bpms, short, fits)
        edges = [short(i, j) for i, j in zip(candidate, candidate[1:])]
        plan = _assemble(rows, limits, candidate, edges)
    if not plan:
        raise ValueError(
            "These excerpts cannot fit safe tempo changes and eight-bar transitions."
        )
    if candidate != original:
        warnings.append(
            "Mix order adjusted for smoother transitions. Your playlist is unchanged."
        )
    if ranked:
        from .recipe_ranking import apply_winners

        apply_winners(plan, rows)
    for i, join in enumerate(plan["transitions"], 1):
        if join["style"] == "section_free_v1":
            why = (
                "No shared tempo within 7%."
                if join["reason"] == "tempo"
                else "Matched tempo, but the beat grid was unreliable."
            )
            warnings.append(
                f"Transition {i} uses {join.get('recipe_name', 'a short crossfade')} without beat sync. {why}"
            )
    key = hashlib.sha256(
        json.dumps(plan, sort_keys=True, allow_nan=False).encode()
    ).hexdigest()
    return dict(
        key=key, duration_s=plan["estimated_duration_s"], plan=plan, warnings=warnings
    )

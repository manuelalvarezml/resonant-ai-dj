"""Bounded, source-coordinate revisions of one section mix join."""

import json
from copy import deepcopy
from hashlib import sha256

from .section_mix import RATE, VERSION, _nearest, duration_s, phrase_samples
from .section_mix import speed as rate

FRAME = 1024  # AAC-LC samples per access unit
GUARD = 16 * FRAME  # solo material at each end, including crossfade handles


def samples(seconds):
    return round(seconds * RATE)


def outgoing_clock(segment):
    """The two-track splice uses the outgoing deck's steady exit rate."""
    ramp = segment.get("tempo_ramp")
    if not ramp:
        return segment
    return dict(segment, source_bpm=ramp["source_bpm"], target_bpm=ramp["target_bpm"])


def source_end(segment, index):
    for loop in segment.get("loops", []):
        if loop["join"] == index and loop.get("exit"):
            return loop["start_s"] + loop["length_s"]
    return segment["end_s"]


def extra(segment, index, outgoing=True):
    if outgoing:
        segment = outgoing_clock(segment)
    # The unmodified source bounds remain available for numbering and undo.
    # Only the audio duration accounts for an omitted outgoing tail.
    span = lambda end: samples((end - segment["start_s"]) / rate(segment))
    skipped = span(segment["end_s"]) - span(source_end(segment, index))
    return -skipped + sum(
        samples(loop["length_s"] / rate(segment)) * loop["repeats"]
        for loop in segment.get("loops", [])
        if loop["join"] == index
    )


def layout(plan, index):
    """First and last affected sample, then the duration, on the ideal clock."""
    pos = 0
    for k, segment in enumerate(plan["segments"]):
        pos += samples(duration_s(segment))
        pos += extra(segment, k - 1, False) + extra(segment, k)
        if k < len(plan["transitions"]):
            duration = samples(plan["transitions"][k]["overlap_s"])
            if k == index:
                first = pos - duration - max(0, extra(segment, k))
                last = pos + extra(plan["segments"][k + 1], k, False)
            pos -= duration
    return first, last, pos


def number(value, maximum=128):
    if type(value) is not int or not 1 <= value <= maximum:
        raise ValueError(f"Use a whole number between 1 and {maximum}.")
    return value


def cue(row, segment, spec):
    matches = [
        s
        for s in row["sections"]
        if s["label"] == spec["label"] and s["label"] not in ("start", "end")
    ]
    if not matches:
        raise ValueError(f"This track has no {spec['label']} section.")
    n = spec.get("occurrence")
    if n is None and len(matches) != 1:
        raise ValueError(
            f"Which {spec['label']}? Specify an occurrence from 1 to {len(matches)}."
        )
    section = matches[-1 if n == -1 else number(1 if n is None else n, len(matches)) - 1]
    bar = 240 / segment["source_bpm"]
    grid = row["downbeats_s"]
    if not grid or abs(_nearest(grid, section["start"]) - section["start"]) > 0.525 * bar:
        raise ValueError("No reliable downbeat near that section.")
    target = _nearest(grid, section["start"]) + (number(spec.get("bar", 1)) - 1) * bar
    if abs(_nearest(grid, target) - target) > 0.065 or target >= section["end"]:
        raise ValueError("That bar is outside the section or has no reliable downbeat.")
    return _nearest(grid, target), section["end"]


def grid_errors(row, segment, start, bars):
    period = 60 / segment["source_bpm"]
    grid, beats = row["downbeats_s"], row["beats_s"]
    if not grid or not beats:
        raise ValueError("This edit needs a measured beat grid.")
    pulses = [start + k * period for k in range(4 * bars)]
    errors = [_nearest(beats, t) - t for t in pulses]
    if (
        sum(abs(_nearest(grid, t) - t) < 0.065 for t in pulses[::4]) < bars * 0.8
        or sum(abs(e) < 0.05 for e in errors) < len(errors) * 0.95
    ):
        raise ValueError("The beats are unreliable here. Choose another bar or section.")
    return [e / rate(segment) for e in errors]


def section_loop(row, segment, anchor, overlap, index, spec):
    """Resolve the displayed source range once, even on an already looped mix."""
    visible = [
        s for s in row["sections"]
        if s["end"] > segment["start_s"] and s["start"] < segment["end_s"]
        and s["end"] > s["start"]
    ]
    if not visible:
        raise ValueError("No numbered sections are available on this track.")
    first = number(spec["first"], len(visible))
    last = number(spec["last"], len(visible))
    selected = visible[first - 1:last]
    if not selected or any(s["label"] in ("start", "end") for s in selected):
        raise ValueError("Choose consecutive musical sections on this deck.")
    if any(abs(a["end"] - b["start"]) > 0.065 for a, b in zip(selected, selected[1:])):
        raise ValueError("These sections do not form a continuous loop.")
    repeats = number(spec["repeats"], 8)
    mode = spec["mode"]
    outgoing = spec["deck"] == "outgoing"
    if mode not in ("exit", "auto", "continue") or (mode == "exit" and not outgoing):
        raise ValueError("Only the outgoing deck can exit at loop out.")
    if "replaceFirst" in spec or "replaceLast" in spec:
        if (mode != "exit" or last >= len(visible) or number(spec["replaceFirst"]) != last + 1
                or number(spec["replaceLast"]) != len(visible)
                or abs(visible[last]["start"] - selected[-1]["end"]) > 0.065):
            raise ValueError("Only the remaining outgoing sections can be replaced at loop out.")

    # Use the same tempo and calibrated cue as the original mix. Adjacent
    # section estimates can be a few milliseconds either side of the beat.
    period = 240 / segment["source_bpm"]
    start = max(selected[0]["start"], segment["start_s"])
    stop = min(selected[-1]["end"], segment["end_s"])
    a, b = (round((v - anchor) / period) for v in (start, stop))
    begin, end = anchor + a * period, anchor + b * period
    if (a < 0 or b <= a or end > anchor + overlap * rate(segment) + 1 / RATE
            or max(abs(start - begin), abs(stop - end)) > 0.065):
        raise ValueError("Choose complete sections on the beat grid inside this transition.")
    grid_errors(row, segment, begin, b - a)
    length = (b - a) * period
    remaining = segment["end_s"] - end
    # Finish after the last pass when it covers the original outgoing tail.
    # Shorter loops and incoming loops continue unless explicitly overridden.
    exit_loop = outgoing and (
        mode == "exit" or (mode == "auto" and repeats * length >= remaining - 1 / RATE)
    )
    return dict(join=index, start_s=begin, length_s=length, repeats=repeats,
                first_section=first, last_section=last, exit=exit_loop)


def revise(parent, rows, transition, edit):
    """No model-supplied filenames, times, filter expressions or absolute indices."""
    plan = deepcopy(parent)
    joins, segments = plan["transitions"], plan["segments"]
    index = number(transition, len(joins)) - 1
    if (
        plan["engine"] != VERSION
        or len(segments) != len(joins) + 1
        or [s["track_id"] for s in segments] != [r["id"] for r in rows]
    ):
        raise ValueError("Only completed section mixes can be edited.")
    left, right = segments[index : index + 2]
    join = joins[index]
    synced = join["style"] == "section_eq_v1"
    if not edit or set(edit) - {
        "outgoing",
        "incoming",
        "loop",
        "removeLoop",
        "sectionLoop",
        "blendBars",
        "bassAfterBars",
        "fadeBars",
    }:
        raise ValueError("Choose one of the listed transition techniques.")
    numbered = edit.get("sectionLoop")
    if numbered and (len(edit) != 1 or numbered.get("deck") not in ("outgoing", "incoming")):
        raise ValueError("Choose one section loop on one deck.")
    loop = edit.get("loop")
    if edit.get("removeLoop") and loop:
        raise ValueError("Choose either a new loop or remove the existing one.")
    if loop and loop["deck"] not in ("outgoing", "incoming"):
        raise ValueError("Name the incoming or outgoing deck.")
    outgoing = outgoing_clock(left)
    anchors = [left["end_s"] - join["overlap_s"] * rate(outgoing), right["start_s"]]
    bars = number(edit.get("blendBars", join["duration_bars"]))
    if bars not in (8, 16, 32):
        raise ValueError("Choose an 8, 16 or 32 bar blend.")
    tempo = min(outgoing["target_bpm"], right["target_bpm"])
    length = phrase_samples(bars, tempo) / RATE
    resizing = bars != join["duration_bars"]
    # A manual envelope replaces the automatic one on this join only.
    # Cue and loop edits can reuse the existing automation unchanged.
    if join.get("recipe_name") and (resizing or "bassAfterBars" in edit or "fadeBars" in edit):
        for key in ("recipe_name", "fit", "curve", "band_s", "mid_s", "high_s", "entry_s", "exit_s"):
            join.pop(key, None)
        join.update(swap_s=length/2, hold_s=length*7/8, attack_s=0.04, ramp_s=0.12)
        if not synced:
            bar = length / bars
            join.update(entry_s=(length-bar)/2, exit_s=(length+bar)/2, attack_s=bar, hold_s=(length-bar)/2)
    swap = length / 2 if resizing else join["swap_s"]
    hold = length * (7 / 8 if synced else 5 / 8) if resizing else join["hold_s"]
    if "bassAfterBars" in edit:
        swap = number(edit["bassAfterBars"], bars - 1) * 240 / tempo
    attack = (0.04 if synced else length / 4) if resizing else join["attack_s"]
    if not synced and "entry_s" in join:
        bar = length / bars
        # A free blend ends at its short crossfade, before the cue window ends.
        if resizing or "bassAfterBars" in edit:
            attack = bar
            fade = bar if resizing else join["exit_s"] - join["hold_s"]
            join.update(entry_s=swap - bar / 2, exit_s=swap + bar / 2)
            hold = join["exit_s"] - fade
        if "fadeBars" in edit:
            hold = join["exit_s"] - number(edit["fadeBars"], bars - 1) * bar
    elif "fadeBars" in edit:
        hold = length - number(edit["fadeBars"], bars - 1) * 240 / tempo
    if abs(swap - attack) < 1 / RATE:
        swap = attack
    if abs(swap - hold) < 1 / RATE:
        hold = swap
    if "entry_s" in join:
        valid = (0 <= join["entry_s"] <= swap <= join["exit_s"] <= length
                 and 0 <= hold < join["exit_s"] and join["entry_s"] + attack <= length)
    else:
        valid = max(attack, join["ramp_s"]) <= swap <= hold < length
    if not valid:
        raise ValueError("Swap bass after the entry fade and before the exit fade starts.")
    join.update(duration_bars=bars, overlap_s=length, swap_s=swap, hold_s=hold, attack_s=attack)
    grids = []
    moved = False
    for k, (deck, segment) in enumerate(zip(("outgoing", "incoming"), (left, right))):
        row = rows[index + k]
        clock = right if k else outgoing
        selected = loop if loop and deck == loop["deck"] else None
        spec = edit.get(deck)
        if selected and selected.get("label"):
            if spec and cue(row, clock, spec) != cue(row, clock, selected):
                raise ValueError("Give one section cue for each deck.")
            spec = selected
        if spec:
            anchors[k], boundary = cue(row, clock, spec)
            join[deck + "_section"] = spec["label"]
            moved = True
        if numbered or loop or edit.get("removeLoop"):
            kept = [l for l in segment.get("loops", []) if l["join"] != index]
            if kept:
                segment["loops"] = kept
            else:
                segment.pop("loops", None)
        if numbered and deck == numbered["deck"]:
            item = section_loop(row, clock, anchors[k], length, index, numbered)
            segment.setdefault("loops", []).append(item)
            segment["loops"].sort(key=lambda item: item["start_s"])
        if selected:
            count = number(selected["bars"], 8)
            if count not in (1, 2, 4, 8):
                raise ValueError("Choose a loop of 1, 2, 4 or 8 bars.")
            offset = 0 if selected.get("label") else number(selected.get("bar", 1), 32) - 1
            period = 240 / clock["source_bpm"]
            start = anchors[k] + offset * period
            if selected.get("label") and start + count * period > boundary + 0.065:
                raise ValueError("That loop extends past the requested section.")
            grid_errors(row, clock, start, count)
            segment.setdefault("loops", []).append(
                dict(
                    join=index,
                    start_s=start,
                    length_s=count * period,
                    repeats=number(selected["repeats"], 8),
                )
            )
            segment["loops"].sort(key=lambda item: item["start_s"])
        for item in segment.get("loops", []):
            if item["join"] != index:
                continue
            if item.get("exit") and (resizing or spec):
                raise ValueError("Remove the exit loop before moving its outgoing cue or blend length.")
            shift = (item["start_s"] - anchors[k]) / rate(clock)
            if (
                shift < -1 / RATE
                or shift + item["length_s"] / rate(clock) > length + 1 / RATE
            ):
                raise ValueError(
                    "The loop must fit inside this phrase. Move or remove it first."
                )
        if synced and (
            resizing
            or spec
            or edit.get("incoming")
            or edit.get("outgoing")
            or (loop and loop.get("label"))
        ):
            grids.append(grid_errors(row, clock, anchors[k], bars))
    if grids:
        drift = sorted(abs(a - b) for a, b in zip(*grids))
        p95 = drift[int(0.95 * (len(drift) - 1))]
        if p95 > 0.060 or max(drift) > 0.125:
            raise ValueError("These sections drift out of sync. Choose another cue.")
        join["drift_p95_s"] = p95
        join["drift_max_s"] = max(drift)
    if moved or resizing:
        left["end_s"] = anchors[0] + length * rate(outgoing)
        right["start_s"] = anchors[1]
    if (("tempo_ramp" in left and anchors[0] < left["tempo_ramp"]["end_s"] + .5 * rate(outgoing))
            or ("tempo_ramp" in right and right["start_s"] + (length + .5) * rate(right)
                > right["tempo_ramp"]["start_s"])):
        raise ValueError("The edit would cross a tempo change. Choose a closer cue or shorter blend.")
    for k, segment in enumerate((left, right), index):
        head = samples(joins[k - 1]["overlap_s"]) if k else 0
        tail = samples(joins[k]["overlap_s"]) if k < len(joins) else 0
        if (
            segment["start_s"] < 0
            or segment["end_s"] > rows[k]["duration_s"] + 1 / RATE
            or samples(duration_s(segment))
            + min(0, extra(segment, k)) < head + tail + RATE
        ):
            raise ValueError(
                "This edit runs past the track or into another blend. Try a shorter phrase."
            )
    if plan == parent:
        raise ValueError("This mix already has those settings.")
    return splice_window(parent, plan, index)


def splice_window(parent, plan, index):
    """Find the shortest interval with identical solo material on either side.

    Keep each join's sub-frame rounding residual separate. Editing a join
    again replaces its residual instead of accumulating another AAC delay.
    """
    old_start, old_end, old_total = layout(parent, index)
    start, end, total = layout(plan, index)
    if total > 3600 * RATE:
        raise ValueError("Keep the edited mix under one hour.")
    join = plan["transitions"][index]
    prior = sum(j.get("rounding_samples", 0) for j in plan["transitions"][:index])
    previous = join.get("rounding_samples", 0)
    delta = total - old_total - previous
    shift = round(delta / FRAME) * FRAME
    residual = shift - delta
    join["rounding_samples"] = residual
    plan["estimated_duration_s"] = total / RATE
    # The original continuous HLS encoder has one leading priming packet.
    offset = FRAME + prior
    first = (min(start, old_start) + offset - GUARD) // FRAME * FRAME
    last = (
        (max(old_end + previous, end + residual - shift) + offset + GUARD + FRAME - 1) // FRAME
    ) * FRAME
    if first < 6 * FRAME or last > old_total + offset + previous - 6 * FRAME:
        raise ValueError("Insufficient clean audio at this splice.")
    clips = deepcopy(plan["segments"][index : index + 2])
    clips[0] = outgoing_clock(clips[0])
    left, right = clips
    exit_ramp = left.pop("tempo_ramp", None)
    entry_ramp = right.pop("tempo_ramp", None)
    for segment in clips:
        segment["loops"] = [
            dict(l, join=0) for l in segment.get("loops", []) if l["join"] == index
        ]
    # For an early exit, the overlap starts earlier too. Decode only up to
    # loop OUT so the renderer cannot append the omitted source sections.
    advance = min(0, extra(left, 0))
    left["start_s"] = left["end_s"] - (
        join["overlap_s"] + (start + offset - first - advance) / RATE
    ) * rate(left)
    left["end_s"] = source_end(left, 0)
    right["end_s"] = right["start_s"] + (
        join["overlap_s"] + (last + shift - end - offset) / RATE
    ) * rate(right)
    if ((exit_ramp and left["start_s"] < exit_ramp["end_s"])
            or (entry_ramp and right["end_s"] > entry_ramp["start_s"])):
        raise ValueError("The patch would cross a tempo change. Use a smaller edit.")
    local = dict(engine=VERSION, segments=clips, transitions=[join])
    if abs(layout(local, 0)[2] - (last - first + shift)) > 1:
        raise ValueError("Invalid patch size.")
    return dict(
        plan=plan,
        key=sha256(json.dumps(plan, sort_keys=True, allow_nan=False).encode()).hexdigest(),
        window=local,
        first=first // FRAME,
        last=last // FRAME,
        shift=shift // FRAME,
        editStart_s=(start + offset) / RATE,
    )

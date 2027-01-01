"""Bounded, composable two-deck moves on the section planner's measured cues."""

from math import isfinite

from .section_mix import RATE, _errors, phrase_samples, speed

# Keep the wire format independent of preset names. The worker accepts only
# complete recipes, even if the job did not come from the current API.
PITCH = "lock vinyl down2 down up up2"
LOOP = "off half beat two bar double"
FILTER = "off high low band"
CUE = "start 1 2 4 8"
TRIM = "flat -6 -3 -1 +1 +3"
TOOLS = {
    "blend": "swap layer fade power beat cut dip",
    "bars": "auto 8 16 32",
    "tempo": "match a b push pull " + " ".join(f"bpm{b}" for b in range(60, 201)),
    "bass": "center early late",
    "eq": "classic highs mids",
    "pitchA": PITCH,
    "pitchB": PITCH,
    "loopA": LOOP,
    "loopB": LOOP,
    "filterA": FILTER,
    "filterB": FILTER,
    "cueA": CUE,
    "cueB": CUE,
    "trimA": TRIM,
    "trimB": TRIM,
    "rhythm": "off gate chop pump pan",
    "color": "off phase flange chorus crush",
    "platter": "off reverse brake spin scratch",
    "tail": "off echo half dotted dub ping room hall",
}


def validate_recipes(recipes, audition=False):
    if not isinstance(recipes, list) or len(recipes) != (1 if audition else 3):
        raise ValueError("Choose three recipes.")
    for i, r in enumerate(recipes):
        if r == "auto" and not audition:
            continue
        if (
            not isinstance(r, dict)
            or r.keys() != TOOLS.keys()
            or any(r[key] not in values.split() for key, values in TOOLS.items())
            or r in recipes[:i]
        ):
            raise ValueError("Invalid or repeated Mix Lab recipe.")


def _tempo(segments, join, choice, notes):
    # Use the intersection of the decks' legal ranges. Preserve both
    # independent clocks if no shared tempo is possible.
    a, b = (s["source_bpm"] for s in segments)
    target = segments[0]["target_bpm"]
    if choice == "match":
        return
    if segments[1]["target_bpm"] != target:
        notes.append("No shared tempo within 7%. Each deck keeps its own clock.")
        return
    requested = (
        int(choice[3:])
        if choice.startswith("bpm")
        else {"a": a, "b": b, "push": target * 1.04, "pull": target * 0.96}[choice]
    )
    clock = max(0.93 * max(a, b), min(requested, 1.07 * min(a, b)))
    # A slower clock also magnifies measured beat offsets.
    if join["style"] == "section_eq_v1":
        clock = max(
            clock, target * max(join["drift_p95_s"] / 0.06, join["drift_max_s"] / 0.125)
        )
        for key in ("drift_p95_s", "drift_max_s"):
            join[key] *= target / clock
    if abs(requested - clock) > 0.001:
        notes.append(f"Tempo limited to {clock:.1f} BPM for stretch and timing.")
    for s in segments:
        s["target_bpm"] = clock


def _loop(segment, size, origin, join, choice, incoming):
    """Substitute whole beats within the window. Keep the output length fixed.

    A repeats into the switch, B repeats from its first open downbeat. Each
    roll adds one bar, except a two-bar loop which adds two. Count samples
    after stretch, exactly as loop_graph and the player's visits do.
    """
    if choice == "off":
        return size
    beats, repeats = {
        "half": (0.5, 8),
        "beat": (1, 4),
        "two": (2, 2),
        "bar": (4, 1),
        "double": (8, 1),
    }[choice]
    beat = 60 / segment["target_bpm"]
    length = round(beats * beat * RATE)
    extra = length * repeats
    swap = round(join["swap_s"] * RATE)
    if incoming:
        at = swap if "entry_s" in join else 0
    else:
        at = max(0, swap - length - extra)
    at += origin
    # Short handoffs at the edges of an eight-bar window still need a
    # complete original pass and enough audio after the last wrap.
    at = min(at, size - extra - length - round(0.01 * RATE))
    if at < origin or length < 2 * round(0.005 * RATE):
        raise ValueError("Insufficient room for a loop.")
    rate = speed(segment)
    segment["loops"] = [
        {
            "start_s": segment["start_s"] + at / RATE * rate,
            "length_s": length / RATE * rate,
            "repeats": repeats,
        }
    ]
    return size - extra


def envelope(join, technique):
    """Seconds from the start of the common window. Fade times are channel gains."""
    span = join["overlap_s"]
    middle = span / 2
    bar = span / join["duration_bars"]
    if technique == "swap":
        return  # Original synchronized section EQ.
    if technique == "layer":
        join.update(attack_s=span / 4, hold_s=middle, ramp_s=min(0.6, bar / 4))
        return
    # Keep incompatible rhythms apart. For a cut the two decks cross over
    # in 80 ms. A dip closes the outgoing fader before opening the other.
    if technique == "dip":
        entry, attack, hold, end = middle, bar, middle - bar, middle
    else:
        half = {"cut": 0.04, "beat": bar / 8}.get(technique, bar / 2)
        entry, attack, hold, end = middle - half, 2 * half, middle - half, middle + half
    join.update(
        entry_s=entry,
        attack_s=attack,
        hold_s=hold,
        exit_s=end,
        swap_s=middle,
        ramp_s=0.02 if technique == "cut" else 0.12,
    )


def _aligned(rows, segments, cues, bars, join):
    """Recheck the pair after shifting either cue or shortening a phrase."""
    offsets = []
    for row, segment, cue in zip(rows, segments, cues):
        errors = _errors(row, cue, 60 / segment["source_bpm"], bars)
        if not errors:
            return False
        offsets.append([e / speed(segment) for e in errors])
    drift = sorted(abs(a - b) for a, b in zip(*offsets))
    join.update(drift_p95_s=drift[int(0.95 * (len(drift) - 1))], drift_max_s=max(drift))
    return join["drift_p95_s"] <= 0.06 and join["drift_max_s"] <= 0.125


def automation(join, recipe, bars, overlap, notes):
    """Apply the same fader and crossover moves to a preview or one set transition."""
    synced = join["style"] == "section_eq_v1"
    span = overlap / RATE
    bar = span / bars
    join.update(
        duration_bars=bars,
        overlap_s=span,
        swap_s=span / 2,
        ramp_s=0.12,
        hold_s=span * 7 / 8,
        attack_s=0.04,
    )
    blend = recipe["blend"]
    if not synced:
        if blend in ("layer", "swap"):
            blend = "power" if blend == "layer" else "beat"
            fallback = (
                "one-bar equal-power fade" if blend == "power" else "one-beat fade"
            )
            notes.append(f"Unreliable sync. Using a {fallback}.")
        if recipe["loopA"] != "off" or recipe["loopB"] != "off":
            notes.append("Loops follow each deck’s BPM without phase sync.")
    envelope(join, blend)
    if blend == "power":
        join["curve"] = "qsin"
    # Offset the crossover within the open faders. For a dip or a hard
    # switch, move both faders with the bass to avoid a hole in the lows.
    shift = {"early": -1, "center": 0, "late": 1}[recipe["bass"]]
    if blend in ("dip", "cut", "beat"):
        for k in ("entry_s", "hold_s", "exit_s", "swap_s"):
            join[k] += shift * bar
    else:
        join["swap_s"] += shift * (bar / 4 if "entry_s" in join else bar)
        if "entry_s" not in join:
            join["hold_s"] = max(join["hold_s"], join["swap_s"])
    if recipe["eq"] != "classic":
        width = min(bar, join["attack_s"] / 4) if "entry_s" in join else bar
        first = join["swap_s"] - width
        second = join["swap_s"] + width
        if recipe["eq"] == "mids":
            first, second = second, first
        join.update(high_s=first, mid_s=second, band_s=min(width, 0.35))
    return blend


def arrange(plan, recipe, rows):
    """Resolve a request to concrete clocks, loop visits and fader automation."""
    segments = plan["segments"]
    left, right = segments
    (join,) = plan["transitions"]
    synced = join["style"] == "section_eq_v1"
    cue = left["end_s"] - join["overlap_s"] * speed(left)
    handles = [
        cue - left["start_s"],
        right["end_s"] - right["start_s"] - join["overlap_s"] * speed(right),
    ]
    notes = []
    _tempo(segments, join, recipe["tempo"], notes)
    available = join["duration_bars"]
    # A later cue may only use material with the same verified local clock.
    # Keep at least eight bars and the original solo handles on both decks.
    offsets = []
    for deck in "AB":
        value = recipe["cue" + deck]
        offset = 0 if value == "start" else int(value)
        if offset > available - 8:
            notes.append(f"No room to advance {deck}. Kept the original cue.")
            offset = 0
        offsets.append(offset)
    if any(offsets):
        available = max(n for n in (8, 16) if n + max(offsets) <= available)
        cue += offsets[0] * 240 / left["source_bpm"]
        right["start_s"] += offsets[1] * 240 / right["source_bpm"]
    requested = recipe["bars"]
    bars = available if requested == "auto" else min(available, int(requested))
    if synced and bars != join["duration_bars"]:
        synced = _aligned(rows, segments, [cue, right["start_s"]], bars, join)
        if not synced:
            join.update(style="section_free_v1", reason="phase")
            bars = 8
            notes.append(
                "The shorter phrase failed the beat check. Using independent timing."
            )
    if requested != "auto" and bars != int(requested):
        notes.append(f"Only {bars} bars fit the measured window.")
    overlap = phrase_samples(bars, min(s["target_bpm"] for s in segments))
    blend = automation(join, recipe, bars, overlap, notes)
    # Keep old readers' technique IDs valid. The explicit recipe and
    # resolved automation carry the richer fader and effect information.
    plan["technique"] = "fade" if blend in ("power", "beat") else blend
    plan["recipe"] = dict(recipe)
    plan["adjustments"] = notes
    total = -overlap
    for i, s in enumerate(segments):
        trim = recipe["trimB" if i else "trimA"]
        if trim != "flat":
            requested_gain = s["gain_db"] + int(trim)
            s["gain_db"] = min(6, max(-24, requested_gain))
            if s["gain_db"] != requested_gain:
                notes.append(
                    f"Deck {'AB'[i]} trim limited to {s['gain_db']:.1f} dB total."
                )
        rate = speed(s)
        if not isfinite(rate) or not 0.929999 <= rate <= 1.070001:
            raise ValueError("Invalid stretch.")
        handle = min(5 * RATE, int(handles[i] / rate * RATE + 1e-7))
        size = handle + overlap
        if not i:
            s["start_s"] = max(0, cue - handle / RATE * rate)
        raw = _loop(
            s, size, 0 if i else handle, join, recipe["loopB" if i else "loopA"], i
        )
        s["end_s"] = s["start_s"] + raw / RATE * rate
        total += size
    plan["estimated_duration_s"] = total / RATE

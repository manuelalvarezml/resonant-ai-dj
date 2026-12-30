"""Rank and trim three independent auditions of one measured section join."""

from copy import deepcopy

from .section_mix import LIGHT, RATE, _compatible, compile_sections, phrase_samples


def _rank(rows, join, segments):
    if join["style"] == "section_free_v1":
        if segments[0]["target_bpm"] != segments[1]["target_bpm"]:
            return "tempo", ("dip", "cut", "fade")
        return "phase", ("fade", "dip", "cut")
    light = sum(join[k] in LIGHT for k in ("outgoing_section", "incoming_section"))
    if not light:
        return "dense", ("cut", "fade", "dip")
    if not _compatible(*(row["key"].get("camelot") for row in rows)):
        return "key", ("fade", "cut", "swap")
    if light == 2 and join["duration_bars"] >= 16 and join["drift_p95_s"] <= .035:
        return "space", ("layer", "swap", "fade")
    return "grid", ("swap", "fade", "cut")


def _envelope(join, technique):
    """Seconds from the start of the common window. Fade times are channel gains."""
    span = join["overlap_s"]
    middle = span / 2
    bar = span / join["duration_bars"]
    if technique == "swap":
        return  # Original synchronized section EQ.
    if technique == "layer":
        join.update(attack_s=span / 4, hold_s=middle, ramp_s=min(.6, bar / 4))
        return
    # Keep incompatible rhythms apart. For a cut the two decks cross over
    # in 80 ms. A dip closes the outgoing fader before opening the other.
    if technique == "dip":
        entry, attack, hold, end = middle, bar, middle - bar, middle
    else:
        half = .04 if technique == "cut" else bar / 2
        entry, attack, hold, end = middle - half, 2 * half, middle - half, middle + half
    join.update(entry_s=entry, attack_s=attack, hold_s=hold, exit_s=end,
                swap_s=middle, ramp_s=.02 if technique == "cut" else .12)


def compile_lab(rows):
    if len(rows) != 2:
        raise ValueError("Choose two tracks.")
    base = compile_sections(rows)
    plan = base["plan"]
    left, right = plan["segments"]
    join = plan["transitions"][0]
    reason, styles = _rank(rows, join, (left, right))
    a, b = (s["target_bpm"] / s["source_bpm"] for s in (left, right))
    cue = max(0, left["end_s"] - join["overlap_s"] * a)
    # Use the same source cues for all comparisons. Free transitions need
    # only eight bars on the slower clock, with no claim of phase alignment.
    if join["style"] == "section_free_v1":
        clock = min(left["target_bpm"], right["target_bpm"])
        join.update(duration_bars=8, overlap_s=phrase_samples(8, clock) / RATE)
        left["end_s"] = cue + join["overlap_s"] * a
    left["start_s"] = max(0, cue - 5 * a)
    right["end_s"] = min(right["end_s"], right["start_s"] + (join["overlap_s"] + 5) * b)
    sizes = [round((s["end_s"] - s["start_s"]) * RATE / rate)
             for s, rate in ((left, a), (right, b))]
    overlap = round(join["overlap_s"] * RATE)
    if min(sizes) < overlap + RATE:
        raise ValueError("Insufficient solo time.")
    plan["estimated_duration_s"] = (sum(sizes) - overlap) / RATE
    previews = []
    for technique in styles:
        variant = deepcopy(plan)
        variant["technique"] = technique
        _envelope(variant["transitions"][0], technique)
        previews.append(dict(plan=variant, duration_s=variant["estimated_duration_s"], warnings=[]))
    return reason, previews

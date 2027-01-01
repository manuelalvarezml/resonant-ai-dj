"""Rank and trim three independent auditions of one measured section join."""

from copy import deepcopy

from .lab_recipes import arrange, envelope, validate_recipes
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
    if light == 2 and join["duration_bars"] >= 16 and join["drift_p95_s"] <= 0.035:
        return "space", ("layer", "swap", "fade")
    return "grid", ("swap", "fade", "cut")


def compile_lab(rows, recipes=None):
    if len(rows) != 2:
        raise ValueError("Choose two tracks.")
    if recipes is None:
        recipes = ["auto"] * 3
    validate_recipes(recipes)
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
    sizes = [
        round((s["end_s"] - s["start_s"]) * RATE / rate)
        for s, rate in ((left, a), (right, b))
    ]
    overlap = round(join["overlap_s"] * RATE)
    if min(sizes) < overlap + RATE:
        raise ValueError("Insufficient solo time.")
    plan["estimated_duration_s"] = (sum(sizes) - overlap) / RATE
    previews = []
    chosen = {r["blend"] for r in recipes if r != "auto"}
    ranked = iter(
        [t for t in styles if t not in chosen] + [t for t in styles if t in chosen]
    )
    for recipe in recipes:
        variant = deepcopy(plan)
        if recipe == "auto":
            technique = next(ranked)
            variant["technique"] = technique
            envelope(variant["transitions"][0], technique)
        else:
            arrange(variant, recipe, rows)
        previews.append(
            {
                "plan": variant,
                "duration_s": variant["estimated_duration_s"],
                "warnings": [],
            }
        )
    return reason, previews

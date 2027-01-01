"""Rank and trim three independent auditions of one measured section join."""

from copy import deepcopy

from .lab_recipes import arrange, validate_recipes
from .recipe_catalog import CATALOG
from .recipe_ranking import rank_recipes
from .section_mix import RATE, compile_sections, phrase_samples


def compile_lab(rows, recipes=None, *, audition=False):
    if len(rows) != 2:
        raise ValueError("Choose two tracks.")
    if recipes is None:
        recipes = ["auto"] * 3
    validate_recipes(recipes, audition)
    base = compile_sections(rows)
    plan = base["plan"]
    left, right = plan["segments"]
    join = plan["transitions"][0]
    chosen = [r["blend"] for r in recipes if r != "auto"]
    winner, names = rank_recipes(rows, join, left, right, chosen)
    reason = winner["fit"]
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
    ranked = iter(name for name in names if CATALOG[name] not in recipes)
    for recipe in recipes:
        variant = deepcopy(plan)
        if recipe == "auto":
            name = next(ranked)
            recipe = CATALOG[name]
            variant["transitions"][0].update(recipe_name=name, fit=reason)
        arrange(variant, recipe, rows)
        previews.append(
            {
                "plan": variant,
                "duration_s": variant["estimated_duration_s"],
                "warnings": [],
            }
        )
    return reason, previews

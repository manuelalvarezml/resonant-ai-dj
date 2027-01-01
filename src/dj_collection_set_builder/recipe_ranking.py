"""Rank the catalog on measured transition windows, without rendering candidates."""

from copy import deepcopy

from .lab_recipes import _aligned, automation
from .recipe_catalog import CATALOG
from .section_mix import LIGHT, _compatible, phrase_samples, speed
from .transition_plan import outgoing_clock

# Relative fader preferences. Long open faders need both a tight grid and
# harmonic room. Short exchanges carry less risk when either is missing.
#                      layer swap fade power beat cut dip
FADERS = {
    "space": (24, 21, 17, 15, 8, 6, 2),
    "grid": (13, 22, 17, 16, 13, 11, 4),
    "dense": (2, 9, 14, 15, 20, 22, 12),
    "key": (1, 6, 21, 19, 17, 18, 14),
    "phase": (0, 0, 23, 15, 14, 19, 20),
    "tempo": (0, 0, 12, 14, 17, 20, 24),
}
BLENDS = ("layer", "swap", "fade", "power", "beat", "cut", "dip")


def _fit(rows, join):
    if join["style"] == "section_free_v1":
        return join["reason"]
    light = sum(join[k] in LIGHT for k in ("outgoing_section", "incoming_section"))
    if not light:
        return "dense"
    if not _compatible(*(row["key"].get("camelot") for row in rows)):
        return "key"
    if light == 2 and join["duration_bars"] >= 16 and join["drift_p95_s"] <= 0.035:
        return "space"
    return "grid"


def _scores(rows, join, clocks, reason):
    """Score ingredients, so combinations compete with the basic moves."""
    synced = join["style"] == "section_eq_v1"
    tight = synced and join["drift_p95_s"] <= 0.030 and join["drift_max_s"] <= 0.080
    out_light = join.get("outgoing_section") in LIGHT
    in_light = join.get("incoming_section") in LIGHT
    a, b = (s["source_bpm"] for s in clocks)
    delta = b / a - 1
    contrast = abs(
        rows[1]["loudness"]["integrated_lufs"] - rows[0]["loudness"]["integrated_lufs"]
    )
    faders = dict(zip(BLENDS, FADERS[reason]))
    for name, r in CATALOG.items():
        blend = r["blend"]
        if not synced and blend in ("layer", "swap"):
            continue
        if r["bars"] != "auto" and int(r["bars"]) > join["duration_bars"]:
            continue
        score = faders[blend]
        if r["eq"] != "classic":
            score += 3 if tight and (not in_light or contrast >= 4) else -1
        if r["filterA"] != "off":
            score += 3 if reason == "key" or contrast >= 5 else -1
            if r["filterA"] == "high" and delta >= 0.05:
                score += 2
        if r["filterB"] != "off":
            score += 2 if not in_light and synced else -1
        if r["tail"] != "off":
            score += 3 if in_light and delta < -0.035 else -2
            if r["tail"] == "hall" and reason == "tempo" and delta < 0:
                score += 5
        if r["loopA"] != "off" or r["loopB"] != "off":
            score += 5 if tight and out_light and abs(delta) >= 0.03 else -6
        if r["tempo"] != "match":
            score += (
                3 if tight and abs(delta) >= 0.04 and r["tempo"] in ("a", "b") else -5
            )
        if r["pitchA"] != "lock" or r["pitchB"] != "lock":
            score -= 5
        if r["platter"] != "off" or r["color"] != "off" or r["rhythm"] != "off":
            score -= 2 if tight else 6
        if not tight and synced and blend in ("swap", "layer"):
            score -= 7
        if reason == "grid" and not out_light and in_light and blend == "power":
            score += 6
        if reason == "dense" and delta >= 0.04 and blend == "beat":
            score += 4
        yield name, score


def _set_window(rows, join, clocks, recipe):
    # A track can enter and leave at different rates. Preserve the planned
    # tempo glide, source progression and key across the intervening solo.
    # Extra loop visits and independent deck retunes remain Lab alternatives.
    if any(
        recipe[k] != CATALOG["Bass swap"][k]
        for k in (
            "tempo",
            "pitchA",
            "pitchB",
            "loopA",
            "loopB",
            "cueA",
            "cueB",
            "trimA",
            "trimB",
        )
    ):
        return None
    candidate = deepcopy(join)
    bars = join["duration_bars"] if recipe["bars"] == "auto" else int(recipe["bars"])
    if join["style"] == "section_free_v1":
        bars = 8
    elif bars != join["duration_bars"]:
        a, b = clocks
        cues = [a["end_s"] - join["overlap_s"] * speed(a), b["start_s"]]
        if not _aligned(rows, clocks, cues, bars, candidate):
            return None
    overlap = phrase_samples(bars, min(s["target_bpm"] for s in clocks))
    automation(candidate, recipe, bars, overlap, [])
    return candidate


def rank_recipes(rows, join, left, right, selected=()):
    """Pick an executable set winner, then maximize contrast between auditions."""
    clocks = (outgoing_clock(left), right)
    reason = _fit(rows, join)
    scores = dict(_scores(rows, join, clocks, reason))
    for name in sorted(scores, key=scores.get, reverse=True):
        window = _set_window(rows, join, clocks, CATALOG[name])
        if window:
            break
    else:
        raise ValueError("No safe transition recipe.")
    window.update(recipe_name=name, fit=reason)
    ranked = [name]
    del scores[name]
    while scores:
        used = {CATALOG[n]["blend"] for n in ranked} | set(selected)
        pick = max(
            scores, key=lambda n: scores[n] - (12 if CATALOG[n]["blend"] in used else 0)
        )
        del scores[pick]
        ranked.append(pick)
    return window, ranked


def apply_winners(plan, rows):
    """Apply each winner in the actual rendered order, before hashing the plan."""
    by_id = {row["id"]: row for row in rows}
    for i, join in enumerate(plan["transitions"]):
        left, right = plan["segments"][i : i + 2]
        pair = [by_id[s["track_id"]] for s in (left, right)]
        winner, _ = rank_recipes(pair, join, left, right)
        # Shorten only the outgoing tail. Its source cue and the start of
        # the next deck stay fixed, as do both neighbors' solo handles.
        diff = join["overlap_s"] - winner["overlap_s"]
        left["end_s"] -= diff * speed(left.get("tempo_ramp", left))
        plan["transitions"][i] = winner

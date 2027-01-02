"""Supplementary checks after the primary screen. No selection on these outcomes."""
from time import perf_counter_ns

import numpy as np

from inputs import CACHE, OUT, read, write, require
from mixing import EXTRA, plan
from rank import (PlaylistQuery, family, search_tracks, midrank,
                  top, measure, parse, components, combine, sparse)


def historical(x):
    files = sorted((CACHE / "estimator-upgrade").rglob("live-[123].json"))
    rows = []
    for path in files:
        record = read(path)
        if not record.get("result"):
            continue
        q = PlaylistQuery.model_validate(record["result"]["query"])
        require(q.limit == 10 and q.semantic and not q.preferred_tags, "Archive format")
        results = {}
        for remove in [(), EXTRA, EXTRA[2:], *[(s,) for s in EXTRA], ("direct",)]:
            query = q.model_copy(update=dict(
                preferences=[v for v in q.preferences if v.tag == "mood:warm" or family(v.tag) not in remove],
                semantic=None if "direct" in remove else q.semantic))
            ref = search_tracks(x["catalog"], query, x["vocab"])
            require(ref.eligible_count == len(x["ids"]), "Archived eligibility changed")
            if not remove:
                require(ref.ranking_version == "hybrid-semantic-v1", "Hybrid fallback")
                original = [m.track.track_id for m in ref.matches]
            results["+".join(remove) or "full"] = len(set(original) & {m.track.track_id for m in ref.matches})
        rows.append(dict(case=str(path.relative_to(CACHE)), shared=results))
    return rows


def practical(x, cases):
    # Explicitly exploratory alternative: keep all but aggression, or replace missing
    # OpenMIC preferences only when an exact-name EffNet instrument tag exists.
    tracks = x["catalog"].tracks
    results = {}
    for case in cases:
        q = parse(case)
        cols = components(tracks, q)
        direct = midrank(x["audio"] @ np.array(case["embedding"]))
        full = top(combine(cols, EXTRA, direct), x["ids"])
        fallback = {}
        for tag, v in cols.items():
            if family(tag) != "instrument_passt":
                fallback[tag] = v
                continue
            substitute = tag.replace("openmic:", "instrument:")
            require(substitute in tracks[0].preference_scores and substitute not in cols,
                    "No unique paired instrument")
            fallback[substitute] = np.array([t.preference_scores[substitute].value for t in tracks])
        alt = top(combine(fallback, EXTRA[:3], direct), x["ids"])
        results[case["name"]] = dict(measure(alt, full, tracks), top=[x["ids"][i] for i in alt])
    return results


def specialists(x):
    # Exact agreement when two heads offer similarly named soft objectives.
    tracks = x["catalog"].tracks
    tags = tracks[0].preference_scores
    matched = {}
    for tag in tags:
        if not tag.startswith("openmic:"):
            continue
        counterpart = tag.replace("openmic:", "instrument:")
        if counterpart in tags:
            orders = [top([t.preference_scores[k].value for t in tracks], x["ids"])
                      for k in [tag, counterpart]]
            matched[tag] = len(set(orders[0]) & set(orders[1]))
    return matched


def latency(x, cases):
    # Compare preindexed scoring only, excluding loading vectors, catalog validation,
    # query encoding, explanations, IO and network. Interleave variants.
    a = x["audio"]
    b = x["probes"]
    profiles = {str(k): sparse(x["profiles"], k) for k in [3, 5, 120]}
    samples = {key: [] for key in ["direct", *profiles]}
    for _ in range(5):
        for case in cases:
            v = np.array(case["embedding"])
            for key in samples:
                t = perf_counter_ns()
                if key == "direct":
                    y = a @ v
                else:
                    r = b @ v
                    y = profiles[key] @ np.maximum(r - r.mean(), 0)
                top(midrank(y), x["ids"])
                samples[key].append((perf_counter_ns() - t) / 1e6)
    return {k: np.percentile(v[16:], [50, 95]).tolist() for k,v in samples.items()}


def supplements(inputs, cases):
    results = {}
    for name, x in inputs.items():
        results[name] = dict(archive=historical(x), alternate=practical(x, cases),
                             instruments=specialists(x), scoring_ms=latency(x, cases))
        print(name, "supplementary checks", flush=True)
    keys = read(OUT/"paired_keys.json")
    rows = sorted([r for r in inputs["Personal"]["rows"] if r["id"] in keys],
                  key=lambda r: (r["bpm"], r["id"]))
    changed = []
    for a, b in zip(rows[::2], rows[1::2]):
        original = plan([a,b])
        alternate = plan([dict(t, key=dict(camelot=keys[t["id"]]["key"][0])) for t in (a,b)])
        changed.append(dict(original=original, alternate=alternate))
    results["swap"] = changed
    write("supplement.json", results)


if __name__ == "__main__":
    from inputs import load, load_cases
    data, features, _, _, bank = load()
    supplements(data, load_cases(bank))

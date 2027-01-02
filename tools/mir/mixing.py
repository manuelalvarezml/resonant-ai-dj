"""Paired decision and historical cost audits. No render or inference."""
from statistics import mean, median
import itertools
import json

import numpy as np
from dj_collection_set_builder.section_mix import compile_sections, _compatible
from inputs import PERSONAL, read, require, write

EXTRA = ("semantic", "emotion_music2emo", "vocal_musicnn", "aggression_vggish", "instrument_passt")


def plan(pair, **change):
    result = compile_sections([dict(r, **change) for r in pair], ranked=True)["plan"]
    transition, = result["transitions"]
    return dict(sync=transition["style"] == "section_eq_v1", recipe=transition["recipe_name"],
                fit=transition["fit"], order=[s["track_id"] for s in result["segments"]],
                cues=[[s["start_s"], s["end_s"]] for s in result["segments"]])


def pairs(rows):
    ordered = sorted(rows, key=lambda r: (r["bpm"], r["id"]))
    results = []
    for pair in zip(ordered[::2], ordered[1::2]):
        full = plan(pair)
        hidden = plan(pair, key={})
        gridless = plan(pair, downbeats_s=[])
        try:
            plan(pair, sections=[])
        except ValueError as error:
            require(str(error) == "Invalid library evidence", "Unexpected section failure")
        else:
            raise AssertionError("Missing section map accepted")
        results.append(dict(full=full, hidden=hidden, gridless=gridless, missing_sections="rejected"))
    return results


def mixing(inputs, features):
    results = {name: pairs(x["rows"]) for name, x in inputs.items()}
    write("transitions.json", results)
    report = {}
    for name, comparisons in results.items():
        report[name] = dict(pairs=len(comparisons), section_rejections=len(comparisons),
                            synced=sum(a["full"]["sync"] for a in comparisons),
                            no_downbeats_synced=sum(a["gridless"]["sync"] for a in comparisons),
                            no_key_synced=sum(a["hidden"]["sync"] for a in comparisons),
                            key_recipe_changes=sum(a["full"]["recipe"] != a["hidden"]["recipe"]
                                                   for a in comparisons),
                            key_cue_changes=sum(a["full"]["cues"] != a["hidden"]["cues"]
                                                for a in comparisons))
    sample = {t["sha256"] for t in read(PERSONAL / "docs/experiments/ANALYSIS_20_TRACKS.json")["tracks"]}
    require(len(sample) == 20 and sample <= features.keys(), "Original timing sample changed")
    keys = {}
    for k, f in features.items():
        alg = {v["algorithm_id"]: v for v in f["algorithms"] if v["status"] in ("passed", "warning")}
        if "key" in alg:
            keys[k] = {tag: (alg[tag]["values"]["camelot"], alg[tag]["metrics"]["wall_time_s"])
                       for tag in ("key", "key_sheetsage2")}
    fixed = [v for k, v in keys.items() if k in sample]
    changes = sum(_compatible(a["key"][0], b["key"][0]) !=
                  _compatible(a["key_sheetsage2"][0], b["key_sheetsage2"][0])
                  for a, b in itertools.combinations(keys.values(), 2))
    report["paired_estimators"] = dict(n=len(keys), sample20_paired=len(fixed),
        exact=sum(a["key"][0] == a["key_sheetsage2"][0] for a in keys.values()),
        sample20_exact=sum(a["key"][0] == a["key_sheetsage2"][0] for a in fixed),
        all_pairs=len(keys) * (len(keys)-1)//2, compatible_flag_flips=changes,
        means_s={tag: mean(a[tag][1] for a in keys.values()) for tag in ("key", "key_sheetsage2")})
    write("paired_keys.json", keys)
    return report


def timing(features):
    records = {}
    for key, track in features.items():
        for a in track["algorithms"]:
            stage = a["algorithm_id"]
            if stage in ("key", "energy", "danceability_musicnn"):
                continue
            require(a["status"] in {"passed", "warning"}, "Missing stage")
            cost = (a.get("metrics") or {}).get("wall_time_s")
            reused = a["values"].get("audio_embeddings_reused", False)
            require(bool(cost) != reused, "Unexpected timing coverage")
            size = len(json.dumps(a["values"], separators=(",", ":")).encode())
            records.setdefault(stage, {})[key] = (track["duration_s"], cost, size)
    require(len(records) == 11 and all(len(v) == 187 for v in records.values()), "Stage coverage")
    report = {}
    for stage, rows in records.items():
        times = [t for d, t, _ in rows.values() if t]
        near = [t for d, t, _ in rows.values() if t and 210 <= d <= 270]
        per_min = mean(t * 60 / d for d, t, _ in rows.values() if t)
        report[stage] = dict(n=len(times), mean_s=mean(times), median_s=median(times),
                             p95_s=float(np.percentile(times, 95)), per_min=per_min,
                             projected4_s=per_min*4, near4_n=len(near), near4_s=mean(near),
                             mean_value_bytes=mean(size for d, t, size in rows.values()))
    complete = [k for k in features if all(rows[k][1] for rows in records.values())]
    report["paired"] = dict(n=len(complete),
        full_mean_s=mean(sum(v[k][1] for v in records.values()) for k in complete),
        optional_mean_s={stage: mean(records[stage][k][1] for k in complete) for stage in EXTRA})
    write("times.json", records)
    return report


if __name__ == "__main__":
    from inputs import load
    data, features, *_ = load()
    write("timing.json", timing(features))
    write("mixing.json", mixing(data, features))

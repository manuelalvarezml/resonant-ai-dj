"""Reproduce PIQ-021 in a private output folder. Only reads saved analysis."""
import hashlib
import json
import os
from pathlib import Path
import platform
import random
import sys

import numpy as np
import pydantic

from checks import supplements
from genre import coverage, REVIEWS
from schedule import forecast
from inputs import (ACCEPTED, CACHE, DEFAULT, ENGINES, OUT, PERSONAL, RELEASE, load,
                    load_cases, read, require, sha, write)
from mixing import EXTRA, mixing, timing
from proxies import proxies
from rank import mask_name, run

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]


def listening(cases, info):
    rng = random.Random(20270102)
    picks = read(OUT / "selection.json")
    budget = picks["budget"]["variant"]
    methods = {"F": "Full ranking", "C": "Five descriptions + genre",
               "E": "Direct MuQ + genre", budget: "Direct + genre + EffNet + Music2Emo",
               mask_name(EXTRA[:-1]): "Full without PaSST"}
    names = {c["name"]: c["text"] for c in cases}
    orders = {row["name"]: row["variants"] for row in read(OUT / "Default-test.json")}
    trials = []
    for case, first, second in [
        ("pop", "F", budget), ("dance", "E", "C"), ("shore", "F", mask_name(EXTRA[:-1])),
        ("house", "E", "C"), ("night", "F", budget), ("jazz", "F", "E"),
        ("beach", "E", "C"), ("techno", "F", "E"), ("sofa", "F", mask_name(EXTRA[:-1])),
        ("picnic", "F", "E"), ("latin", "E", "C"), ("sensual", "F", "E")]:
        order = orders[case]
        sides = [first, second]
        rng.shuffle(sides)
        pair = dict(title=case.capitalize(), text=names[case])
        for i, method in enumerate(sides):
            ranking = order[method]["top"]
            track = next(k for k in ranking if k not in order[sides[1-i]]["top"])
            t = info[track]
            ref = t["id"]
            path = DEFAULT / "audio" / ref / (ref + ".mp3")
            require(path.is_file() and path.resolve().is_relative_to((DEFAULT / "audio").resolve()),
                    "Missing review file")
            pair["ab"[i]] = dict(method=methods[method], rank=ranking.index(track)+1,
                                  track=t["artist"] + " · " + t["title"], id=ref,
                                  src=os.path.relpath(path.resolve(), OUT.resolve()))
        trials.append(pair)
    doc = dict(run=hashlib.sha256(json.dumps(trials).encode()).hexdigest()[:16], pairs=trials)
    write("blind-key.json", doc)
    template = (HERE / "listen.html").read_text()
    (OUT / "Listen.html").write_text(template.replace("__TRIALS__", json.dumps(doc).replace("<", "\\u003c")))


def manifest(data, bank, cases):
    files = dict(reviews=REVIEWS, history=DEFAULT / "migration/r02/evidence/state.json",
                 planner=RELEASE / "planner.json", default=ENGINES / "quality.json",
                 dj=ENGINES / "dj.json", groups=ACCEPTED / "complete.json", flags=DEFAULT / "cohort.csv",
                 archive=ACCEPTED / "playlists.json", sample=PERSONAL / "docs/experiments/ANALYSIS_20_TRACKS.json",
                 sections=PERSONAL / "output/keys-20261228/sections.json",
                 text_bank=CACHE / "semantic-description-banks/musical-character-v2-120.json",
                 requests=OUT / "cases.txt")
    for path in (CACHE / "estimator-upgrade").rglob("live-[123].json"):
        files[str(path.relative_to(CACHE))] = path
    code = [*HERE.glob("*.py"), HERE/"PROTOCOL.md", HERE/"listen.html",
            ROOT/"deploy/analysis/timing.py", ROOT/"deploy/analysis/artifacts.py"]
    for module in ("ranking", "semantic_ranking", "search", "semantic_audio", "models", "taxonomy"):
        code.append(ROOT / "packages/prompt-to-playlist/src/prompt_to_playlist" / (module+".py"))
    for module in ("section_mix", "recipe_ranking", "lab_recipes", "recipe_catalog", "transition_plan"):
        code.append(ROOT / "src/dj_collection_set_builder" / (module+".py"))
    record = dict(schema="resonant/mir-ablation/1", python=platform.python_version(),
                  numpy=np.__version__, pydantic=pydantic.__version__, platform=platform.platform(),
                  files={k: sha(v) for k,v in files.items()},
                  code={str(f.relative_to(ROOT)):sha(f) for f in sorted(code)},
                  bank=bank["bank_digest"], encoder=bank["encoder_id"],
                  queries=[{k:v for k,v in c.items() if k != "embedding"} for c in cases],
                  catalogs={k:dict(ids=x["ids"], version=x["catalog"].catalog_id,
                                   artists=[t.artist for t in x["catalog"].tracks],
                                   titles=[t.title for t in x["catalog"].tracks])
                            for k,x in data.items()})
    return record


def main():
    os.umask(0o077)
    require(OUT.resolve().is_relative_to((PERSONAL / "output").resolve()), "Use private project output")
    data, features, info, labels, bank = load()
    cases = load_cases(bank)
    if sys.argv[1:] == ["--listening-only"]:
        listening(cases, info)
        return
    require(not sys.argv[1:], "Unexpected arguments")
    require(not (OUT / "manifest.json").exists(), "Use a new output directory")
    initial = manifest(data, bank, cases)
    forecast()
    write("genre.json", coverage(features))
    costs = timing(features)
    write("timing.json", costs)
    write("mixing.json", mixing(data, features))
    write("proxies.json", proxies(data["Default"], info, labels))
    run(data, cases, info, costs["paired"]["optional_mean_s"])
    supplements(data, cases)
    listening(cases, info)
    require(initial == manifest(data, bank, cases), "Inputs changed")
    outputs = sorted([*OUT.glob("*.json"), OUT / "Listen.html"])
    write("manifest.json", dict(initial, outputs={f.name: sha(f) for f in outputs}))


if __name__ == "__main__":
    main()

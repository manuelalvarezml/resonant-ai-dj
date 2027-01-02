"""Offline adapter for private release snapshots. No media or model reads."""
import csv
import hashlib
import json
import os
from pathlib import Path

import numpy as np

from prompt_to_playlist.cloud_catalog import digest
from prompt_to_playlist.models import Catalog, Vocabulary
from prompt_to_playlist.semantic_audio import BANK_DIGEST, BANK

PERSONAL = Path(os.environ["P"])
DEFAULT = Path(os.environ["L"])
OUT = Path(os.environ["OUT"])
CACHE = PERSONAL / "packages/prompt-to-playlist/output"
RELEASE = PERSONAL / "output/cloud-releases/first-release/private"
ACCEPTED = DEFAULT / "migration/r04/accepted"
ENGINES = DEFAULT / "migration/r03/evidence/engines"


def require(condition, message):
    if not condition:
        raise ValueError(message)


def sha(path):
    return hashlib.sha256(path.read_bytes()).hexdigest()


def read(path, expected=None):
    raw = path.read_bytes()
    if expected:
        require(hashlib.sha256(raw).hexdigest() == expected, path.name)
    return json.loads(raw)


def write(name, value):
    (OUT / name).write_text(json.dumps(value, indent=2, allow_nan=False) + "\n")


def load():
    verify = read(ACCEPTED / "verified.json")
    demo = read(ENGINES / "quality.json", verify["playlistiq"]["sha256"])
    dj = read(ENGINES / "dj.json", verify["djmix"]["sha256"])
    manifest = read(ACCEPTED / "complete.json")
    info = {t["sha256"]: t for t in manifest["tracks"]}
    with (DEFAULT / "cohort.csv").open() as file:
        labels = {t["candidate_id"]: t for t in csv.DictReader(file) if t["selection"] == "Pilot"}
    for t in info.values():
        label = labels[t["id"]]
        require((label["artist"], label["title"], label["curated_group"]) ==
                (t["artist"], t["title"], t["style"]), "Mismatched editorial record")
    planner = read(RELEASE / "planner.json")
    payload = planner["payload"]
    require(digest(payload) == planner["payload_sha256"], "Unexpected personal snapshot")
    personal = payload["presets"]["quality"]
    sections = read(PERSONAL / "output/keys-20261228/sections.json")["tracks"]
    features, owner_dj = {}, []
    for source in payload["sources"]:
        key = source["sha256"]
        f = read(RELEASE / "features" / (key + ".json"))
        require(key == source["id"] == f["sha256"] and digest(f) == source["feature_sha256"]
                and f["status"] == "complete", "Feature identity mismatch")
        features[key] = f
        values = {a["algorithm_id"]: a["values"] for a in f["algorithms"]}
        rhythm = values["rhythm"]
        owner_dj.append(dict(id=key, key=values["key_sheetsage2"], duration_s=f["duration_s"],
                             loudness=values["loudness"], sections=sections[key],
                             **{k: rhythm[k] for k in ("beats_s", "downbeats_s", "bpm")}))
    require(len(info) == 100 and len(features) == 187 and set(info).isdisjoint(features), "Catalog size")
    bank = read(CACHE / "semantic-description-banks/musical-character-v2-120.json")
    require(bank["bank_digest"] == BANK_DIGEST and len(BANK) == 120 and
            [(row["id"], row["description"]) for row in bank["concepts"]] == list(BANK.items()), "Bank")
    probes = np.array([c["embedding"] for c in bank["concepts"]])
    require(np.allclose(np.linalg.norm(probes, axis=1), 1), "Probe norm")
    inputs = {}
    for name, snapshot, rows, index in (("Default", demo, dj, info),
                                       ("Personal", personal, owner_dj, features)):
        catalog = Catalog.model_validate(snapshot["catalog"])
        vocab = Vocabulary.model_validate(snapshot["vocabulary"])
        tracks = catalog.tracks
        ids = [t.track_id for t in tracks]
        require(len(ids) == len(index) == len(rows) and
                set(ids) == set(index) == {r["id"] for r in rows}, "DJ coverage")
        require(all(t.semantic_audio and t.semantic_audio.encoder_id == bank["encoder_id"]
                    and t.semantic_audio.sampling_policy == "muq-3x10s-v1"
                    and len(t.semantic_audio.segments) == 3 and t.bpm
                    and len(t.preference_scores) == 128 for t in tracks), "Incomplete evidence")
        vectors = np.array([[s.embedding for s in t.semantic_audio.segments] for t in tracks])
        require(np.allclose(np.linalg.norm(vectors, axis=2), 1), "Segment norm")
        audio = vectors.mean(axis=1)
        profiles = audio @ probes.T
        if name == "Personal":
            for key, profile in zip(ids, profiles, strict=True):
                stage = next(a["values"] for a in features[key]["algorithms"]
                             if a["algorithm_id"] == "semantic_audio")
                require(stage["descriptor_bank_digest"] == BANK_DIGEST and
                        np.max(np.abs(profile - [stage["descriptors"][k]["mean"] for k in BANK])) < 1e-9,
                        "Cached character scores disagree")
        inputs[name] = dict(catalog=catalog, vocab=vocab, rows=rows, ids=ids,
                            audio=audio, profiles=profiles, probes=probes)
    return inputs, features, info, labels, bank


def load_cases(bank):
    cases = []
    for line in (OUT / "cases.txt").read_text().splitlines():
        split, name, prefix, *tags = line.split()
        path, = (CACHE / "semantic-text-cache").glob(prefix + "*.json")
        text = read(path)
        require(text["encoder"] == bank["encoder_id"] and text["text"] not in BANK.values(), name)
        cases.append(dict(split=split, name=name, tags=tags, sha256=sha(path), **text))
    require(len({q["name"] for q in cases}) == len({q["text"] for q in cases}) == 48 and
            [q["split"] for q in cases] == ["dev"] * 32 + ["test"] * 16, "Split")
    return cases

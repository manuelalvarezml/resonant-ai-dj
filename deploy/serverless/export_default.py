"""Export a reviewed Default candidate locally, without model or cloud access.

Run with packages/prompt-to-playlist/src on PYTHONPATH. Supply a private evidence
directory and a fresh destination outside the checkout. The resulting upload
plan references the original audio in place. It is operator data, never a
browser asset. Only upload enumerated keys after rechecking sizes and hashes.
"""
import argparse
import hashlib
import json
import math
from pathlib import Path
import re

from prompt_to_playlist.cloud_catalog import canonical, fingerprints, project_features
from prompt_to_playlist.feature_catalog import catalog_from_features
from prompt_to_playlist.specialists import LABELS

STAGES = {
    "metadata", "loudness", "rhythm", "semantic", "genre_maest", "semantic_audio",
    "emotion_music2emo", "vocal_musicnn", "aggression_vggish", "instrument_passt",
    "key_sheetsage2",
}
DISPLAY_FIELDS = {
    "metadata": ("codec", "sample_rate_hz", "channels", "bit_rate_bps"),
    "loudness": ("integrated_lufs", "loudness_range_lu", "true_peak_dbtp"),
    "rhythm": ("bpm", "beats_s", "downbeats_s"),
    "semantic_audio": ("descriptors",),
    "emotion_music2emo": ("scores", "valence_mean", "arousal_mean", "coverage_fraction"),
    "key_sheetsage2": ("tonic", "mode", "standard_key", "camelot"),
}
SHA = re.compile("[a-f0-9]{64}")


def require(ok, message):
    if not ok:
        raise ValueError(message)


def digest(raw):
    return hashlib.sha256(raw).hexdigest()


def verified(raw, record):
    require(len(raw) == record["bytes"] and digest(raw) == record["sha256"],
            "Evidence checksum or size mismatch")
    return raw


def public_features(feature):
    # Explicit display fields only. Never pass through metadata tags, analysis
    # logs, model paths, segment embeddings or the unfiltered private payload.
    public = {k: feature[k] for k in ("sha256", "duration_s", "status", "policy",
                                     "quality_status", "feature_version")}
    public["genres"] = [{k: g[k] for k in ("genre", "probability")} for g in feature["genres"]]
    public["algorithms"] = []
    for row in feature["algorithms"]:
        stage, values = row["algorithm_id"], row["values"]
        if stage == "semantic":
            view = {"heads": {k: {"scores": v["scores"]} for k, v in values["heads"].items()}}
        else:
            fields = DISPLAY_FIELDS.get(stage, ("scores",))
            view = {k: values[k] for k in fields if k in values}
        public["algorithms"].append(dict(algorithm_id=stage, status=row["status"], values=view))
    return public


def inventory(manifest):
    tracks = manifest["tracks"]
    require(manifest["schema"] == "resonant/default-library/1"
            and manifest["policy"] == "maest-top6-v1"
            and manifest["feature_version"] == "selected-estimators-v3-character120"
            and len(tracks) == 100 and sum(t["category"] == "Electronic" for t in tracks) == 60
            and len({t["id"] for t in tracks}) == len({t["sha256"] for t in tracks}) == 100
            and manifest["counts"] == dict.fromkeys(STAGES | {"allin1"}, 100),
            "Wrong candidate inventory")
    for t in tracks:
        require(SHA.fullmatch(t["sha256"]) and re.fullmatch("R[0-9]{3}", t["id"])
                and t["license"]["cc0"] == "https://creativecommons.org/publicdomain/zero/1.0/"
                and SHA.fullmatch(t["license"]["page_sha256"])
                and (t["acquisition"] != "FMA" or SHA.fullmatch(t["license"]["notice_sha256"]))
                and t["stages"].keys() == STAGES | {"allin1"}
                and all(s["status"] in ("passed", "warning") for s in t["stages"].values()),
                "Invalid source, license or incomplete stage")
    return tracks


def materialize(root):
    accepted = root / "migration/r04/accepted"
    receipt = json.loads((accepted / "verified.json").read_bytes())
    manifest = json.loads(verified((accepted / "complete.json").read_bytes(), receipt["manifest"]))
    tracks = inventory(manifest)
    sources = json.loads((accepted / "sources.json").read_bytes())
    audit = json.loads((accepted / "audit.json").read_bytes())
    records = {r["key"]: r for r in audit["objects"]}
    require(len(records) == len(audit["objects"]) == 1300 and len(sources) == 100
            and receipt["sources"] == 100 and receipt["stages"] == 1200,
            "Incomplete candidate audit")
    items, mixes, public, audio = [], [], [], {}
    identities = {k: {} for k in LABELS}
    for t in tracks:
        h, ref = t["sha256"], t["id"]
        source = sources[h]
        path = root / "audio" / ref / (ref + ".mp3")
        require(source["id"] == ref and source["sha256"] == h
                and path.resolve() == path and path.is_file() and path.stat().st_size == source["bytes"],
                "Invalid source reference")
        with path.open("rb") as stream:
            require(hashlib.file_digest(stream, "sha256").hexdigest() == h, "Source bytes changed")
        audio[h] = (path, source["bytes"])
        for record in [t["features"], *(s["artifact"] for s in t["stages"].values())]:
            audit_row = records[record["key"]]
            require(all(record[k] == audit_row[k] for k in ("bytes", "sha256")),
                    "Manifest disagrees with saved cloud audit")

        def saved(kind, record):
            key = f"{kind}/{h}.json"
            require(record["key"] == key, "Invalid snapshot reference")
            return json.loads(verified((root / "migration/snapshot" / key).read_bytes(), record))

        feature = saved("features", t["features"])
        sections = saved("sections", t["stages"]["allin1"]["artifact"])
        rows = {a["algorithm_id"]: a for a in feature["algorithms"]}
        require(feature["sha256"] == h == sections["source_sha256"]
                and feature["quality_status"] == feature["status"] == "complete"
                and feature["feature_version"] == manifest["feature_version"]
                and feature["policy"] == manifest["policy"]
                and len(rows) == len(feature["algorithms"]) == 11 and rows.keys() == STAGES
                and all(rows[k]["status"] == t["stages"][k]["status"] for k in rows)
                and sections["model"] == "harmonix-all", "Incompatible saved analysis")
        v = {k: a["values"] for k, a in rows.items()}
        require(v["metadata"]["codec"] == "mp3" and len(v["semantic_audio"]["descriptors"]) == 120
                and len(v["rhythm"]["downbeats_s"]) >= 2 and len(v["rhythm"]["beats_s"]) >= 2
                and all(1 <= v["emotion_music2emo"][k] <= 9 for k in ("valence_mean", "arousal_mean")),
                "Incomplete quality coverage")
        for stage in identities:
            origin = t["stages"][stage]["origin"]
            identity = manifest["profiles"][origin]["specialists"][stage]
            require(v[stage]["model_id"] == identity, "Unapproved model identity")
            identities[stage][h] = identity
        end = 0
        for seg in sections["segments"]:
            require(seg["start"] == end < seg["end"] and math.isfinite(seg["end"]),
                    "Discontinuous section map")
            end = seg["end"]
        require(end > 0 and abs(end - feature["duration_s"]) <= 1, "Incomplete section map")
        title, artist = t["title"], t["artist"]
        require(title.strip() and max(len(title), len(artist)) <= 500, "Invalid catalog metadata")
        items.append(dict(id=h, sha256=h, title=title, artist=artist, features=feature))
        mixes.append(dict(id=h, sha256=h, evidence_sha256=t["features"]["sha256"],
                          duration_s=feature["duration_s"], bpm=v["rhythm"]["bpm"],
                          beats_s=v["rhythm"]["beats_s"], downbeats_s=v["rhythm"]["downbeats_s"],
                          key=v["key_sheetsage2"], loudness=v["loudness"], sections=sections["segments"]))
        public.append(dict(id=h, fileHash=h, sourceVersion=h, title=title, artist=artist, album="",
                           duration=feature["duration_s"], status="ready", kind="cloud", addedAt=0,
                           color=len(public) % 6, evidence=[], features=public_features(feature)))
    # Recreate and compare both verified serving objects exactly. These pure
    # transforms use saved estimates only and never decode or analyze audio.
    catalog, vocab = catalog_from_features(items, estimator_profile="quality",
                                           published_specialist_identities=identities)
    quality = dict(schema="resonant/private-quality/1", fingerprints=fingerprints(),
                   catalog=catalog.model_dump(mode="json", by_alias=True),
                   vocabulary=vocab.model_dump(mode="json", by_alias=True))
    verified(canonical(quality), receipt["playlistiq"])
    dj = verified(canonical(mixes), receipt["djmix"])
    projected = [dict(item, features=project_features(item["features"])) for item in items]
    planner = canonical(dict(schema="resonant/default-planner/1", quality=quality, items=projected))
    return receipt, audio, public, mixes, planner, dj


def export(evidence, output, state_bucket):
    root, dest = evidence.resolve(), output.resolve()
    require(not dest.is_relative_to(Path(__file__).resolve().parents[2])
            and not dest.is_relative_to(root) and re.fullmatch(r"resonant-[a-z0-9-]{3,50}", state_bucket),
            "Choose a fresh private directory outside the checkout and evidence, and a state bucket")
    receipt, audio, public, mixes, planner, dj = materialize(root)
    dest.mkdir(mode=0o700, parents=True, exist_ok=False)
    engines = {"planner": planner, "dj": dj}
    bank = canonical({"model": "harmonix-all", "tracks": {m["id"]: m["sections"] for m in mixes}})
    pages = [public[i:i + 25] for i in range(0, len(public), 25)]
    index = canonical(dict(schema="resonant/default-index/1", libraryId="default",
                           manifestSha256=receipt["manifest"]["sha256"],
                           qualitySha256=receipt["playlistiq"]["sha256"],
                           displaySha256=digest(canonical(public)), sectionsSha256=digest(bank),
                           audio={h: size for h, (_, size) in audio.items()},
                           engines={k: dict(sha256=digest(b), bytes=len(b)) for k, b in engines.items()}))
    release = digest(index)
    uploads = []

    def put(bucket, key, raw):
        path = dest / bucket / key
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_bytes(raw)
        uploads.append(dict(bucket=bucket, key=key, localPath=str(path), sha256=digest(raw),
                            bytes=len(raw), cacheControl="private,no-store", contentType="application/json"))

    for key, raw in dict(engines, index=index).items():
        put("state", f"catalogs/{release}/{key}.json", raw)
    prefix = f"library/catalogs/{release}/"
    membership = dict(id="default", releaseId=release, tracks=[dict(id=h, sha256=h) for h in audio])
    for h, (path, size) in audio.items():
        uploads.append(dict(bucket="media", key=prefix + f"media/{h}.mp3", localPath=str(path),
                            sha256=h, bytes=size, cacheControl="private,no-store", contentType="audio/mpeg"))
    paths = []
    for page_id, page in enumerate(pages):
        key = prefix + f"page-{page_id}.json"
        put("media", key, canonical(dict(releaseId=release, tracks=page)))
        paths.append("/" + key)
    sections = prefix + f"sections/{digest(bank)}.json"
    put("media", sections, bank)
    put("media", prefix + "current.json", canonical(dict(
        contract_version="resonant-player/static-library/1", libraryId="default",
        releaseId=release, trackCount=len(audio), pages=paths, sectionsUrl="/" + sections,
        resultOrigin=f"https://{state_bucket}.s3.us-east-2.amazonaws.com")))
    (dest / "membership.json").write_bytes(canonical(membership))
    plan = dict(schema="resonant/default-export/1", releaseId=release, stateBucket=state_bucket,
                trackCount=len(audio), uploads=uploads)
    (dest / "upload-plan.json").write_bytes(canonical(plan))
    return release


if __name__ == "__main__":
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--evidence", type=Path, required=True)
    cli.add_argument("--output", type=Path, required=True)
    cli.add_argument("--state-bucket", required=True)
    args = cli.parse_args()
    print(export(args.evidence, args.output, args.state_bucket))

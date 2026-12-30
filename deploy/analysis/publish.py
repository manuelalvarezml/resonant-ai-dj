"""Assemble new ready tracks from pinned private objects. No inference or audio reads."""
import json
import os
import time

from . import artifacts as a
from . import queue
from .broker import load_result, ref_key


def get(s3, bucket, key, expected):
    response = s3.get_object(Bucket=bucket, Key=key)
    body = response["Body"]
    try:
        data = body.read(32 * 1024**2 + 1)
    finally:
        body.close()
    a.require(a.sha(data) == expected and response["VersionId"] not in ("", "null"))
    return json.loads(data)


def put(s3, bucket, name, raw):
    try:
        s3.put_object(Bucket=bucket, Key=name, Body=raw, IfNoneMatch="*", ContentType="application/json",
                      CacheControl="private,no-store", ServerSideEncryption="AES256")
    except Exception as error:
        if getattr(error, "response", {}).get("ResponseMetadata", {}).get("HTTPStatusCode") != 412:
            raise
    get(s3, bucket, name, a.sha(raw))


def assemble(db, s3, bucket, owner, track, source):
    from prompt_to_playlist.cloud_catalog import project_features
    from prompt_to_playlist.feature_catalog import top_genres
    from deploy.serverless.export_default import public_features
    h = source["sha256"]
    a.require(h == track["id"] == track["playableSha256"] and source["versionId"] == track["versionId"]
              and source["sourceKey"] == track["sourceKey"] and source["bytes"] == track["bytes"])
    saved = {}
    for stage in a.STAGES:
        task = a.task(owner, h, stage)
        ref = db.get(*ref_key(task))
        a.require(ref)
        _, result = load_result(s3, bucket, task, source, ref)
        saved[stage] = result["evidence"]
    values = {stage: saved[stage]["result"]["values"] for stage in a.PLAYLIST}
    feature = dict(sha256=h, duration_s=values["metadata"]["duration_s"], feature_version=a.FEATURE,
                   policy=a.POLICY, status="complete", quality_status="complete",
                   algorithms=[saved[k]["result"] for k in a.PLAYLIST],
                   genres=top_genres(values["genre_maest"]["scores"]))
    display = dict(public_features(feature), sections=saved["allin1"]["segments"])
    metadata = track["metadata"]
    item = dict(id=h, sha256=h, title=metadata["title"], artist=metadata.get("artist", ""),
                features=project_features(feature))
    rhythm = values["rhythm"]
    mix = dict(id=h, sha256=h, duration_s=feature["duration_s"], evidence_sha256=a.sha(a.encode(feature)),
               bpm=rhythm["bpm"], beats_s=rhythm["beats_s"], downbeats_s=rhythm["downbeats_s"],
               loudness=values["loudness"], key=values["key_sheetsage2"], sections=display["sections"],
               object_key=track["sourceKey"], version_id=track["versionId"], bytes=track["bytes"])
    return item, mix, a.encode(display)


def read_previous(s3, bucket, owner, release):
    if not release:
        return [], []
    a.require(a.SHA.fullmatch(release))
    folder = "catalogs/" + release + "/"
    index = get(s3, bucket, folder + "index.json", release)
    a.require(index["schema"] == "resonant/personal-index/1" and index["owner"] == owner)
    return [get(s3, bucket, folder + engine + ".json", index["engines"][engine]["sha256"])
            for engine in ("planner", "dj")]


def revision(owner, items, mixes):
    from prompt_to_playlist.feature_catalog import catalog_from_features
    from prompt_to_playlist.specialists import LABELS
    ids = {row["id"] for row in items}
    a.require(0 < len(items) <= 100 and len(ids) == len(items) == len(mixes)
              and ids == {r["id"] for r in mixes})
    models = {k: a.PINS[k]["model_id"] for k in LABELS}
    catalog, _ = catalog_from_features(items, estimator_profile="quality",
                                       published_specialist_identities=models)
    a.require(len(catalog.tracks) == len(items) and all(
        t.semantic_audio and t.bpm and "openmic:piano" in t.preference_scores
        and t.preference_scores["vocals:vocal"].source.startswith(models["vocal_musicnn"] + "/")
        and t.preference_scores["mood:aggressive"].source.startswith(models["aggression_vggish"] + "/")
        for t in catalog.tracks))
    objects = {"planner": a.encode(items), "dj": a.encode(mixes)}
    refs = {k: dict(sha256=a.sha(raw), bytes=len(raw)) for k, raw in objects.items()}
    index = dict(schema="resonant/personal-index/1", libraryId="personal", owner=owner,
                 engines=refs, models=models, audio={m["id"]: m["bytes"] for m in mixes})
    objects["index"] = a.encode(index)
    return a.sha(objects["index"]), objects


def advance(db, row, library, published, release, now):
    # One conditional transaction activates both readers. A failed CAS leaves
    # only unreferenced private objects. No ready count advances independently.
    owner, upload = row["job"]["owner"], row["job"]["uploadId"]
    a.require(set(published) <= queue.complete(row) and library["owner"] == owner)
    previous = library.get("engineReleaseId")
    if previous and previous != release:
        history = library.setdefault("engineHistory", [])
        if previous not in history:
            history.append(previous)
    library["engineReleaseId"] = release
    row["published"] = sorted(set(row.get("published", [])) | set(published))
    done = len(row["published"]) == len(row["job"]["tracks"])
    gate = dict(TableName=db.table, Key=db.encode(dict(pk=queue.CONTROL, sk="META")),
                ConditionExpression="#publish = :yes", ExpressionAttributeNames={"#publish": "publish"},
                ExpressionAttributeValues=db.encode({":yes": True}))
    extra = [{"ConditionCheck": gate}]
    if done:
        row["state"] = "complete"
        extra.append(db.remove(queue.POINTERS, owner + "#" + upload))
        if row["reservedMicros"]:
            amount = row["reservedMicros"]
            # DynamoDB cannot condition-check and update the same item twice.
            gate.update(UpdateExpression="ADD heldMicros :delta",
                        ConditionExpression="#publish = :yes AND heldMicros >= :amount",
                        ExpressionAttributeValues=db.encode({":yes": True, ":delta": -amount, ":amount": amount}))
            extra[0] = {"Update": gate}
            row["reservedMicros"] = 0
    queue.progress(row, now)
    record = next(r for r in library["imports"] if r["id"] == upload)
    record.update(state=row["state"], ready=len(row["published"]))
    db.commit(row, library, extra=extra)


def publish(db, s3, bucket, row, now):
    owner = row["job"]["owner"]
    sources = {t["sha256"]: t for t in row["job"]["tracks"]}
    pending = queue.complete(row) - set(row.get("published", []))
    if not pending:
        return 0
    library = db.get("LIBRARY#" + owner)
    a.require(library["owner"] == owner)
    items, mixes = read_previous(s3, bucket, owner, library.get("engineReleaseId"))
    a.require({x["id"] for x in items} == {t["id"] for t in library["tracks"] if t["status"] == "ready"})
    display = {}
    for track in library["tracks"]:
        h = track["id"]
        if h in pending:
            item, mix, projection = assemble(db, s3, bucket, owner, track, sources[h])
            items.append(item)
            mixes.append(mix)
            display[h] = projection
            if len(display) >= 8:
                break
    a.require(display)
    release, objects = revision(owner, items, mixes)
    base = "catalogs/" + release + "/"
    for track in library["tracks"]:
        h = track["id"]
        if h in display:
            name = base + "display/" + h + ".json"
            put(s3, bucket, name, display[h])
            track.update(status="ready", featuresKey=name, featuresSha256=a.sha(display[h]))
    for kind, raw in objects.items():
        put(s3, bucket, base + kind + ".json", raw)
    # Refresh the job after the object writes. Concurrent stages may have
    # finished. Their status must not be lost or force a costly stale retry.
    latest = db.get(row["pk"])
    a.require(latest["job"] == row["job"] and latest.get("published") == row.get("published"))
    advance(db, latest, library, display, release, now)
    return len(display)


def handler(event, context):
    import boto3
    db = queue.Ledger(boto3.client("dynamodb"), os.environ["STATE_TABLE"])
    if db.get(queue.CONTROL).get("publish") is not True:
        return {"published": 0, "paused": True}
    s3, count = boto3.client("s3"), 0
    for row in db.jobs():
        if context.get_remaining_time_in_millis() < 45_000:
            break
        try:
            count += publish(db, s3, os.environ["STATE_BUCKET"], row, int(time.time()))
        except Exception as exc:
            # Continue unrelated owners. The unchanged durable pointer will
            # retry on the next tick, without launching any analyzer.
            print("publish_failed", type(exc).__name__)
    return {"published": count}

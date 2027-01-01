"""Render new sets or revise one owned transition without modifying the parent."""

from __future__ import annotations

import json
import os
import shutil
import tempfile
import time
import uuid
from concurrent.futures import ThreadPoolExecutor
from decimal import Decimal
from pathlib import Path

import boto3
from botocore.config import Config
import track_levels
from catalogs import Policy, default_mix, personal_engine
from edit_intent import translate

from dj_collection_set_builder.ingest import sha256_file
from dj_collection_set_builder.mix_lab import compile_lab
from dj_collection_set_builder.render import RenderError
from dj_collection_set_builder.render_timing import render_coordinates
from dj_collection_set_builder.section_hls import render_hls
from dj_collection_set_builder.section_mix import compile_sections
from dj_collection_set_builder.transition_balance import balance
from dj_collection_set_builder.transition_plan import revise
from dj_collection_set_builder.transition_render import render_edit

TERMINAL = {"complete", "failed", "cancelled", "expired"}


def handler(event, context):
    options = Config(
        connect_timeout=3,
        read_timeout=15,
        retries={"mode": "standard", "total_max_attempts": 5},
    )
    table = boto3.resource("dynamodb", region_name="us-east-2", config=options).Table(
        os.environ["RESONANT_STATE_TABLE"]
    )
    s3 = boto3.client("s3", region_name="us-east-2", config=options)
    bucket = os.environ["RESONANT_MEDIA_BUCKET"]
    key = {"pk": "MIX#" + str(event.get("jobId")), "sk": "META"}

    def read():
        return table.get_item(Key=key, ConsistentRead=True).get("Item")

    policy = Policy.load(os.environ["RESONANT_RELEASE_ID"])
    job = read()
    if (
        not job
        or job["status"] != "dispatching"
        or job["releaseId"] != event.get("releaseId")
        or not policy.admits(job["releaseId"])
        or job["deadline"] <= time.time()
    ):
        return {"ignored": True}
    try:
        binding = policy.bind(job)
    except ValueError:
        return {"ignored": True}
    attempt = str(uuid.uuid4())
    prefix = f"mixes/{job['owner']}/{job['id']}/{attempt}/"
    try:
        table.update_item(
            Key=key,
            UpdateExpression="SET #s=:running, attempt=:attempt, prefix=:prefix",
            ConditionExpression=("#s=:pending AND deadline>:now AND #r=:release AND #o=:owner AND "
                                 + ("#l=:library" if "libraryId" in job else "attribute_not_exists(#l)")),
            ExpressionAttributeNames={"#s": "status", "#r": "releaseId", "#o": "owner", "#l": "libraryId"},
            ExpressionAttributeValues={
                ":running": "preparing", ":release": job["releaseId"], ":owner": job["owner"],
                **({":library": job["libraryId"]} if "libraryId" in job else {}),
                ":pending": "dispatching",
                ":attempt": attempt,
                ":prefix": prefix,
                ":now": int(time.time()),
            },
        )
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        return {"ignored": True}

    def update(**values):
        names = {f"#v{i}": k for i, k in enumerate(values)}
        vals = {
            f":v{i}": json.loads(json.dumps(v), parse_float=Decimal)
            for i, v in enumerate(values.values())
        }
        table.update_item(
            Key=key,
            UpdateExpression="SET " + ", ".join(f"#v{i}=:v{i}" for i in range(len(values))),
            ConditionExpression="attempt=:attempt AND #s IN (:a,:b,:c)",
            ExpressionAttributeNames={**names, "#s": "status"},
            ExpressionAttributeValues={
                **vals,
                ":attempt": attempt,
                ":a": "preparing",
                ":b": "playable",
                ":c": "verifying",
            },
        )

    def edit_stage(stage):
        # Keep the job non-playable until the edited M4A has been verified and uploaded.
        nonlocal phase
        phase = stage
        update(editStage=stage)

    last_check = 0

    def cancelled():
        nonlocal last_check
        if context.get_remaining_time_in_millis() < 20000:
            raise RenderError("Mix render deadline reached.")
        if time.monotonic() - last_check < 1:
            return False
        last_check = time.monotonic()
        current = read()
        return (
            not current
            or current.get("attempt") != attempt
            or current["status"] in TERMINAL
            or current["deadline"] <= time.time()
        )

    work = Path(tempfile.mkdtemp(prefix="resonant-mix-"))
    phase = "compiling"
    try:
        if binding == "default":
            catalog = default_mix(s3, os.environ["RESONANT_STATE_BUCKET"], policy.default)
        elif binding == "uploaded":
            _, catalog = personal_engine(s3, os.environ["RESONANT_STATE_BUCKET"], job["releaseId"],
                                         job["owner"], "dj")
        else:
            catalog = {}
        if binding == "personal" or (binding == "uploaded" and job["owner"] == policy.owner):
            evidence = json.loads(Path("/opt/resonant/evidence.json").read_text())
            bank = json.loads(Path("/opt/resonant/sections.json").read_text())["tracks"]
            for t in evidence["tracks"]:
                if t["id"] in catalog:
                    raise RenderError("Duplicate private source")
                catalog[t["id"]] = dict(t, sections=bank[t["id"]])
        rows = [render_coordinates(catalog[key]) for key in job["trackIds"]]
        editing = "parentId" in job
        lab = job.get("lab") is True
        if lab:
            reason, previews = compile_lab(rows, job.get("recipes"), audition=bool(job.get("auditionOf")))
        elif editing:
            parent = table.get_item(
                Key={"pk": "MIX#" + job["parentId"], "sk": "META"},
                ConsistentRead=True,
            ).get("Item")
            if (
                not parent
                or parent["owner"] != job["owner"]
                or policy.bind(parent) != binding
                or parent["id"] != job["parentId"]
                or parent["releaseId"] != job["releaseId"]
                or parent["ttl"] <= time.time()
                or parent["status"] != "complete"
                or parent["trackIds"] != job["trackIds"]
                or parent["prefix"]
                != f"mixes/{job['owner']}/{parent['id']}/{parent['attempt']}/"
            ):
                raise RenderError("The original mix is unavailable.")

            # Restore integer counts without rounding fractional cue positions.
            def numeric(value):
                return int(value) if value == int(value) else float(value)

            plan = json.loads(json.dumps(parent["plan"], default=numeric))
            transition = int(job["transition"])
            expected = parent["verification"]["hashes"]["mix.m4a"]
            if cancelled():
                raise RenderError("Mix cancelled.")
            edit_stage("interpreting")
            try:
                edit = translate(job["prompt"], transition, plan, rows)
                edit_stage("preparing")
                compiled = revise(plan, rows, transition, edit)
                if "sectionLoop" in edit:
                    spec = edit["sectionLoop"]
                    deck = transition - 1 if spec["deck"] == "outgoing" else transition
                    loops = compiled["plan"]["segments"][deck]["loops"]
                    spec["exit"] = next(item["exit"] for item in loops if item["join"] == transition - 1)
            except ValueError as error:
                raise RenderError(str(error)) from error
            compiled["duration_s"] = compiled["plan"]["estimated_duration_s"]
            compiled["warnings"] = list(parent.get("warnings", []))
            if (plan["transitions"][transition - 1]["style"] == "section_free_v1"
                    and "entry_s" not in plan["transitions"][transition - 1]):
                # Preserve the unsynced warning even after changing blend length.
                compiled["warnings"] = [
                    f"Transition {transition} uses a {compiled['plan']['transitions'][transition - 1]['duration_bars']}-bar EQ blend without beat sync."
                    if w.startswith(f"Transition {transition} ")
                    else w
                    for w in compiled["warnings"]
                ]
            rows = rows[transition - 1 : transition + 1]
            update(edit=edit, editStart_s=compiled["editStart_s"])
        else:
            try:
                compiled = compile_sections(rows, ranked=job.get("rankVersion") == 1)
                # Persist and pin the same order used by the renderer and edits.
                by_id = {r["id"]: r for r in rows}
                rows = [by_id[s["track_id"]] for s in compiled["plan"]["segments"]]
            except ValueError as error:
                raise RenderError(
                    "Cannot fit safe transitions of at least eight bars for these tracks. Try a different order."
                ) from error
        source = work / "sources"
        source.mkdir()
        out = work / "render"
        seconds = sum(c["duration_s"] for c in previews) if lab else compiled["duration_s"]
        if (
            sum(t["bytes"] for t in rows)
            + (3600 * 160000 if editing else seconds * 70000)
            + 100 * 1024**2
            > shutil.disk_usage(work).free
        ):
            raise RenderError("Insufficient temporary storage for this playlist.")

        # Scan only cache misses while the existing, bounded download pool is active.
        # Keep meter I/O separate from the renderer's retry policy.
        levels = boto3.client("dynamodb", region_name="us-east-2",
                              config=Config(connect_timeout=1, read_timeout=1,
                                            retries={"total_max_attempts": 1}))

        def fetch(t):
            if cancelled():
                raise RenderError("Mix cancelled.")
            # Content-addressed keys are immutable by release policy; pin the S3
            # version from HEAD, then hash bytes against the frozen analysis.
            version = t.get("version_id") if binding == "uploaded" else None
            source_bucket = (policy.upload_bucket or os.environ["RESONANT_UPLOAD_BUCKET"]) if version else bucket
            head = s3.head_object(Bucket=source_bucket, Key=t["object_key"],
                                  **({"VersionId": version} if version else {}))
            if version and head.get("VersionId") != version:
                raise RenderError("Source version changed.")
            if head["ContentLength"] != t["bytes"] or not head.get("VersionId"):
                raise RenderError("Source version or size mismatch.")
            dest = source / f"{t['sha256']}.mp3"
            s3.download_file(
                source_bucket,
                t["object_key"],
                str(dest),
                ExtraArgs={"VersionId": head["VersionId"]},
            )
            if sha256_file(dest) != t["sha256"]:
                raise RenderError("Source checksum mismatch.")
            if cancelled():
                raise RenderError("Mix cancelled.")
            frames = track_levels.prepare(levels, table.name, job, t, dest, meter_deadline)
            return {"sha256": t["sha256"], "s3_version_id": head["VersionId"]}, frames

        phase = "fetching sources"

        def fetch_parent():
            path = work / "parent.m4a"
            s3.download_file(bucket, parent["prefix"] + "mix.m4a", str(path))
            if sha256_file(path) != expected:
                raise RenderError("The original mix could not be verified.")
            return path

        meter_deadline = time.monotonic() + min(15, context.get_remaining_time_in_millis() / 1000 - 45)
        with ThreadPoolExecutor(max_workers=3) as pool:
            if editing:
                prior = pool.submit(fetch_parent)
            versions, profiles = map(list, zip(*pool.map(fetch, rows)))
            if editing:
                recording = prior.result()
                saved = parent["source_versions"]
                if versions != saved[transition - 1 : transition + 1]:
                    raise RenderError("Source versions changed since this mix was created.")
                versions = saved

        if not lab:
            if editing or job.get("balanceVersion") == 1:
                balance(compiled, rows, profiles)
            update(
                trackIds=[s["track_id"] for s in compiled["plan"]["segments"]],
                duration_s=compiled["duration_s"],
                warnings=compiled["warnings"],
                plan=compiled["plan"],
                recipe_key=compiled["key"],
            )

        def cache():
            table.put_item(Item={
                "pk": "MIXCACHE#" + job["owner"] + "#" + job["requestHash"],
                "sk": "META", "jobId": job["id"], "ttl": job["ttl"],
            })

        def publish(e):
            nonlocal phase
            phase = "publishing " + e["event"]
            if cancelled():
                raise RenderError("Mix cancelled.")
            if e["event"] == "verifying":
                update(status="verifying")
                return
            if e["event"] not in ["segments", "complete"]:
                return
            for name in e["files"]:
                kind = (
                    "audio/mp4"
                    if name.endswith((".mp4", ".m4s", ".m4a"))
                    else "application/json"
                )
                s3.upload_file(
                    str(out / name),
                    bucket,
                    prefix + name,
                    ExtraArgs={
                        "ContentType": kind,
                        "CacheControl": "private,max-age=31536000,immutable",
                        "ServerSideEncryption": "AES256",
                    },
                )
            if cancelled():
                raise RenderError("Mix cancelled.")
            if not editing:
                s3.put_object(
                    Bucket=bucket,
                    Key=prefix + "index.m3u8",
                    Body=e["manifest"].encode(),
                    ContentType="application/vnd.apple.mpegurl",
                    CacheControl="private,no-store",
                    ServerSideEncryption="AES256",
                )
            if e["event"] == "segments":
                update(status="playable", available_s=e["available_s"])
            else:
                update(
                    status="complete",
                    available_s=e["result"]["duration_s"],
                    duration_s=e["result"]["duration_s"],
                    verification=e["result"],
                    source_versions=versions,
                )
                cache()

        deadline = max(1, min(780, context.get_remaining_time_in_millis() / 1000 - 30))
        if lab:
            # Reuse one pinned source fetch and one admission. Publish only
            # verified M4As, and expose no playback until every preview succeeds.
            results = []
            for index, preview in enumerate(previews):
                phase = f"rendering preview {index + 1}"
                update(rendering=index + 1)
                folder = out / str(index)
                result = render_hls(source, preview, folder, cancelled=cancelled,
                                    deadline_s=deadline)
                if cancelled():
                    raise RenderError("Mix cancelled.")
                s3.upload_file(
                    str(folder / "mix.m4a"), bucket, prefix + f"preview-{index}.m4a",
                    ExtraArgs={"ContentType": "audio/mp4", "ServerSideEncryption": "AES256",
                               "CacheControl": "private,max-age=31536000,immutable"},
                )
                results.append(dict(plan=preview["plan"], duration_s=result["duration_s"],
                                    sha256=result["hashes"]["mix.m4a"],
                                    measurements=result["measurements"]))
            update(status="complete", previews=results, recommendation=reason,
                   duration_s=results[0]["duration_s"], available_s=results[0]["duration_s"],
                   source_versions=versions)
            cache()
        elif editing:
            result = render_edit(
                source, recording, compiled, out, cancelled=cancelled, deadline_s=deadline,
                on_stage=edit_stage,
            )
            edit_stage("saving")
            publish({"event": "complete", "files": ["mix.m4a"], "result": result})
        else:
            phase = "rendering"
            render_hls(
                source,
                compiled,
                out,
                progress=publish,
                cancelled=cancelled,
                deadline_s=deadline,
            )
        return {"complete": True}
    except Exception as error:
        # Keep operational evidence private; never expose storage paths to users.
        print(
            json.dumps(
                {
                    "event": "mix_failed",
                    "jobId": job["id"],
                    "phase": phase,
                    "errorType": type(error).__name__,
                    "detail": str(error)[:1500],
                }
            ),
            flush=True,
        )
        message = (
            str(error)[:1500]
            if isinstance(error, RenderError)
            else "Mix preparation failed. Retry or contact the owner."
        )
        if job.get("auditionOf"):
            message = "Could not verify this audition. Try another recipe."
        elif job.get("lab"):
            message = "Could not verify all three previews. Try another pair or reverse the order."
        try:
            update(status="failed", error=message)
        except table.meta.client.exceptions.ConditionalCheckFailedException:
            pass
        return {"failed": True}
    finally:
        shutil.rmtree(work, ignore_errors=True)

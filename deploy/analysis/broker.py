"""Private Lambda for the scoped workload identity. No browser endpoint."""
import os
import time

from . import artifacts as a
from . import queue, timing
from .controller import funded


def load_result(s3, bucket, t, track, ref=None):
    name = a.key(t)
    args = dict(Bucket=bucket, Key=name)
    if ref:
        a.require(ref["key"] == name)
        args["VersionId"] = ref["versionId"]
    try:
        response = s3.get_object(**args)
    except s3.exceptions.NoSuchKey:
        if ref:
            raise a.Conflict("Verified object missing") from None
        return None
    body = response["Body"]
    try:
        raw = body.read(a.MAX_ARTIFACT + 1)
    finally:
        body.close()
    result = a.read(t, raw, track["durationMs"])
    version = response["VersionId"]
    a.require(version and version != "null")
    actual = dict(key=name, sha256=a.sha(raw), versionId=version, bytes=len(raw))
    if ref:
        a.require(all(actual[k] == ref[k] for k in actual))
    return actual, result


def ref_key(t):
    return ("EVIDENCE#" + t["owner"] + "#" + t["sha256"], t["stage"] + "#" + t["profile"])


def acknowledge(db, s3, bucket, pool, row, slot, lease, track, t, now, error=None):
    """A lost PUT reply or expired grant must never trigger another saved stage."""
    receipt = db.get(*ref_key(t))
    try:
        result = load_result(s3, bucket, t, track, receipt)
    except a.Conflict:
        error, result = "conflict", None
    if not result and not error:
        return False
    extra = []
    if result:
        error = None
        if not receipt:
            row["workerMs"] = row.get("workerMs", 0) + result[1]["metrics"]["wallMs"]
            row["peakRssBytes"] = max(row.get("peakRssBytes", 0), result[1]["metrics"]["peakRssBytes"])
            pk, sk = ref_key(t)
            ref, evidence = result
            extra.append(db.put(dict(pk=pk, sk=sk, **ref, status=evidence["status"],
                                     metrics=evidence["metrics"], finishedAt=evidence["finishedAt"])))
    queue.finish(pool, row, slot, lease["token"], now, error=error)
    if row["state"] == "running":
        current = [row if r["pk"] == row["pk"] else r for r in db.jobs()]
        timing.summarize(current, pool, now)
    db.commit(pool, row, extra=extra)
    return True


def broker(db, s3, event, now, env):
    pool = db.get(queue.POOL)
    if pool.get("state") != "running" or event["run"] != pool["requestId"]:
        return {"wait": True}
    slot = str(event["slot"])
    a.require(slot in ("0", "1", "2", "3"))
    bucket = env["STATE_BUCKET"]
    action = event["action"]
    pool["heartbeatAt"] = now
    if action == "claim":
        if not funded(db.get(queue.CONTROL), now):
            return {"wait": True}
        work = queue.claim(db, pool, slot, now)
        if not work:
            return {"wait": True}
        lease, t, track = work
        pool = db.get(queue.POOL)
        row = db.get(lease["pk"])
        if acknowledge(db, s3, bucket, pool, row, slot, lease, track, t, now):
            return {"restored": True}
        # A task gets one version-pinned input and one create-only result.
        def sign(method, params):
            return s3.generate_presigned_url(method, Params=params, ExpiresIn=a.DRAIN)
        output = dict(Bucket=bucket, Key=a.key(t))
        return dict(token=lease["token"], task=t, track=track,
                    source=sign("get_object", dict(Bucket=env["UPLOAD_BUCKET"], Key=track["sourceKey"],
                                                   VersionId=track["versionId"])),
                    read=sign("get_object", output),
                    write=sign("put_object", dict(output, IfNoneMatch="*")))
    lease = pool["leases"].get(slot)
    a.require(lease and lease["token"] == event["token"])
    row = db.get(lease["pk"])
    queue.current(pool, row, slot, event["token"], now)
    if action == "heartbeat":
        lease["until"] = min(pool["deadline"], now + 150)
        row["heartbeatAt"] = now
        db.commit(pool, row)
    else:
        a.require(action == "finish")
        track = next(r for r in row["job"]["tracks"] if r["sha256"] == lease["sha256"])
        t = a.task(lease["owner"], lease["sha256"], lease["stage"])
        acknowledge(db, s3, bucket, pool, row, slot, lease, track, t, now,
                    event.get("error") or "transport")
    return {"ok": True}


def handler(event, context):
    import boto3
    from botocore.config import Config
    db = queue.Ledger(boto3.client("dynamodb"), os.environ["STATE_TABLE"])
    now = int(time.time())
    if os.environ["MODE"] == "watchdog":
        from .gcp import Compute
        from .controller import tick
        return tick(db, Compute(), now)
    s3 = boto3.client("s3", config=Config(signature_version="s3v4", request_checksum_calculation="when_required"))
    return broker(db, s3, event, now, os.environ)

"""Four account-fair leases. The durable queue is the acceptance transaction."""
import math
from collections import Counter
from decimal import Decimal
from uuid import uuid4

from .artifacts import DRAIN, PLAYLIST, SHA, STAGES, UUID, require, task

POINTERS = "ANALYSIS#QUEUE"
POOL = "ANALYSIS#POOL"
CONTROL = "UPLOAD#CONTROL"
SLOTS = 4
MAX_ATTEMPTS = 3
# Mean stage seconds in the prior four-slot CPU run.
SECONDS = dict(zip(STAGES, (.65, 5.15, 10, 4.19, 16.14, 15.25, 26.46, 2.87, 4.86, 21, 115, 139)))


def validate_job(row):
    job = row["job"]
    owner, upload = job["owner"], job["uploadId"]
    require(UUID.fullmatch(owner) and UUID.fullmatch(upload)
            and row["pk"] == f"ANALYSIS#{owner}#{upload}" and row["sk"] == "META"
            and job["schema"] == "resonant/analysis-job/1" and job["generation"] > 0
            and 0 < len(job["tracks"]) <= 100)
    seen = set()
    for track in job["tracks"]:
        h = track["sha256"]
        require(SHA.fullmatch(h) and h not in seen and track["versionId"] not in ("null", "")
                and isinstance(track["versionId"], str) and 0 < track["bytes"] <= 6 * 1024**3
                and track["sourceKey"] == f"accepted/{owner}/{upload}/{h}.mp3"
                and 0 < track["durationMs"] <= 24_000_000)
        seen.add(h)
    require(sum(t["durationMs"] for t in job["tracks"]) <= 24_000_000)


def complete(row):
    return {h for h, saved in row.get("completed", {}).items() if set(saved) == set(STAGES)}


def candidates(row, occupied):
    if row["state"] not in ("queued", "running"):
        return
    # Advance the first ten in acceptance order. A long structure task can
    # overlap the same track's ordered PlaylistIQ chain on a free slot.
    for track in row["job"]["tracks"]:
        h = track["sha256"]
        saved = row.get("completed", {}).get(h, [])
        for chain in (PLAYLIST, ("allin1",)):
            stage = next((s for s in chain if s not in saved), None)
            if not stage or (row["job"]["owner"], h, stage) in occupied:
                continue
            if row.get("failures", {}).get(h, {}).get(stage, {}).get("attempts", 0) >= MAX_ATTEMPTS:
                continue
            yield track, stage


def eligible(control, now):
    return (control.get("enabled") is True and control.get("dispatch") is True
            and 0 <= control["heldMicros"] <= control["remainingMicros"] <= 30_000_000
            and control["remainingMicros"] > 0 and control["expiry"] > now + DRAIN)


def choose(pool, rows, slot, now):
    require(str(slot) in {"0", "1", "2", "3"})
    if pool["state"] != "running" or pool["deadline"] <= now + DRAIN:
        return None
    leases = pool.setdefault("leases", {})
    for i, lease in list(leases.items()):
        if lease["until"] <= now:
            del leases[i]
    if str(slot) in leases:
        return None
    active = Counter(x["owner"] for x in leases.values())
    occupied = {(x["owner"], x["sha256"], x["stage"]) for x in leases.values()}
    turns = pool.setdefault("turns", {})
    jobs = sorted(rows, key=lambda r: (active[r["job"]["owner"]], turns.get(r["job"]["owner"], 0),
                                      r.get("lastTurn", 0), r["pk"]))
    for row in jobs:
        proposal = next(candidates(row, occupied), None)
        if not proposal:
            continue
        validate_job(row)
        track, stage = proposal
        owner = row["job"]["owner"]
        counter = pool["counter"] = pool.get("counter", 0) + 1
        turns[owner] = row["lastTurn"] = counter
        row.update(state="running", heartbeatAt=now)
        lease = dict(owner=owner, pk=row["pk"], stage=stage, sha256=track["sha256"],
                     generation=row["job"]["generation"], token=str(uuid4()), startedAt=now,
                     until=now + 150)
        leases[str(slot)] = lease
        return row, lease, task(owner, track["sha256"], stage), track
    return None


def current(pool, row, slot, token, now):
    lease = pool["leases"].get(str(slot))
    require(lease and lease["token"] == token and lease["pk"] == row["pk"] and lease["until"] > now
            and lease["generation"] == row["job"]["generation"] and row["state"] == "running")
    return lease


def progress(row, now, slots=None):
    tracks = row["job"]["tracks"]
    published = set(row.get("published", []))
    remaining = []
    for track in tracks:
        h = track["sha256"]
        if h in published:
            continue
        saved = row.get("completed", {}).get(h, [])
        fraction = sum(SECONDS[s] for s in STAGES if s not in saved) / sum(SECONDS.values())
        remaining.append((104.08 + 1.086 * track["durationMs"] / 1000) * fraction)
    ready = len(published)

    def estimate(count):
        if not count:
            return 0
        if (not slots or row["state"] != "running" or row.get("failures")
                or not sum(remaining[:count])):
            return None
        return math.ceil(max(sum(remaining[:count]) / slots, max(remaining[:count]) * .6) * 1.05)

    row["progress"] = dict(ready=ready, total=len(tracks), state=row["state"], updatedAt=now,
                           firstTenSeconds=estimate(max(0, min(10, len(tracks)) - ready)),
                           remainingSeconds=estimate(len(remaining)))
    return row["progress"]


def finish(pool, row, slot, token, now, *, error=None):
    lease = current(pool, row, slot, token, now)
    h, stage = lease["sha256"], lease["stage"]
    del pool["leases"][str(slot)]
    row["heartbeatAt"] = now
    if error:
        require(error in ("interrupted", "timeout", "estimator", "transport", "conflict"))
        failures = row.setdefault("failures", {}).setdefault(h, {})
        attempts = failures.get(stage, {}).get("attempts", 0) + 1
        failures[stage] = dict(kind=error, attempts=MAX_ATTEMPTS if error == "conflict" else attempts, at=now)
    else:
        saved = row.setdefault("completed", {}).setdefault(h, [])
        if stage not in saved:
            saved.append(stage)
        failures = row.get("failures", {})
        failures.get(h, {}).pop(stage, None)
        if not failures.get(h):
            failures.pop(h, None)
    if len(complete(row)) == len(row["job"]["tracks"]):
        row["state"] = "publishing"
    elif not any(x["pk"] == row["pk"] for x in pool["leases"].values()) and not next(candidates(row, set()), None):
        row["state"] = "review"
    progress(row, now, 1 + sum(x["pk"] == row["pk"] for x in pool["leases"].values()))


class Ledger:
    """Low-level DynamoDB client. Each write uses a revision fence, including
    the pool row so two dispatchers cannot admit the same stage or fifth slot."""
    def __init__(self, client, table):
        from boto3.dynamodb.types import TypeDeserializer, TypeSerializer
        self.client, self.table = client, table
        self.serializer, self.deserializer = TypeSerializer(), TypeDeserializer()

    def encode(self, values):
        return {k: self.serializer.serialize(v) for k, v in values.items()}

    def decode(self, values):
        def integers(value):
            if isinstance(value, dict):
                return {k: integers(v) for k, v in value.items()}
            if isinstance(value, list):
                return [integers(x) for x in value]
            return int(value) if isinstance(value, Decimal) and value == int(value) else value
        return integers({k: self.deserializer.deserialize(v) for k, v in values.items()})

    def get(self, pk, sk="META"):
        data = self.client.get_item(TableName=self.table, Key=self.encode(dict(pk=pk, sk=sk)),
                                    ConsistentRead=True)
        return self.decode(data.get("Item", {}))

    def jobs(self):
        items, cursor = [], {}
        while True:
            page = self.client.query(TableName=self.table, KeyConditionExpression="pk = :q",
                                     ExpressionAttributeValues=self.encode({":q": POINTERS}),
                                     ConsistentRead=True, **cursor)
            for ptr in page["Items"]:
                row = self.get("ANALYSIS#" + self.decode(ptr)["sk"])
                validate_job(row)
                items.append(row)
            if not page.get("LastEvaluatedKey"):
                return items
            cursor = {"ExclusiveStartKey": page["LastEvaluatedKey"]}

    def put(self, row):
        version = row.get("revision")
        item = dict(row, revision=(version or 0) + 1)
        op = dict(TableName=self.table, Item=self.encode(item))
        if version is None:
            op.update(ConditionExpression="attribute_not_exists(revision)")
        else:
            op.update(ConditionExpression="revision = :r", ExpressionAttributeValues=self.encode({":r": version}))
        return {"Put": op}

    def remove(self, pk, sk):
        return {"Delete": dict(TableName=self.table, Key=self.encode(dict(pk=pk, sk=sk)))}

    def commit(self, *rows, extra=()):
        self.client.transact_write_items(TransactItems=[self.put(row) for row in rows] + list(extra))


def claim(db, pool, slot, now):
    control = db.get(CONTROL)
    if not eligible(control, now):
        return None
    rows = db.jobs()
    chosen = choose(pool, rows, slot, now)
    if chosen:
        row, lease, t, track = chosen
        progress(row, now, sum(x["pk"] == row["pk"] for x in pool["leases"].values()))
        guard = dict(TableName=db.table, Key=db.encode(dict(pk=CONTROL, sk="META")),
                     ConditionExpression="#e=:yes AND #d=:yes AND expiry > :stop",
                     ExpressionAttributeNames={"#e": "enabled", "#d": "dispatch"},
                     ExpressionAttributeValues=db.encode({":yes": True, ":stop": now + DRAIN}))
        db.commit(pool, row, extra=[{"ConditionCheck": guard}])
        return lease, t, track
    return None

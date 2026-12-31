"""Read-only, aggregate operator report. No audio, private keys, paths or account IDs in output."""
import argparse
from collections import Counter
from datetime import datetime, timezone
from decimal import Decimal
import json
from pathlib import Path
import re
import subprocess
import sys
import time

ROOT = Path(__file__).resolve().parents[2]
if __package__ in (None, ""):
    sys.path.insert(0, str(ROOT))

from deploy.analysis import timing
from deploy.analysis.artifacts import STAGES, UUID

PROFILE, REGION, TABLE = "manueldev", "us-east-2", "resonant-uploads"
JOB = re.compile(f"ANALYSIS#{UUID.pattern}#{UUID.pattern}")
STATES = ("queued", "running", "review", "publishing", "complete")
# A filtered scan also finds finished jobs after their queue pointers are gone.
# Exclude manifests, names, object paths, leases and provider error messages.
FIELDS = ("pk sk state progress createdAt heartbeatAt actual retryCount forecasts completed published workerMs cpuMs peakRssBytes "
          "metrics finishedAt started deadline at vmAbsent diskAbsent chargedMicros held heldMicros remainingMicros").split()


def check(condition):
    if not condition:
        raise ValueError("Operator target or report data did not pass validation")


def number(value):
    check(isinstance(value, (int, Decimal)) and not isinstance(value, bool) and int(value) == value and value >= 0)
    return int(value)


def utc(seconds):
    return datetime.fromtimestamp(number(seconds), timezone.utc).isoformat().replace("+00:00", "Z")


def interval(values):
    values = [number(v) for v in values if v is not None]
    if not values:
        return None
    return {"firstUtc": utc(min(values)), "lastUtc": utc(max(values))}


def stats(values):
    values = [number(v) for v in values if v is not None]
    if not values:
        return {"samples": 0}
    return dict(samples=len(values), min=min(values), mean=round(sum(values) / len(values), 1), max=max(values))


def retries(rows):
    counts = [number(r["retryCount"]) for r in rows if "retryCount" in r]
    return dict(samples=len(counts), total=sum(counts) if counts else None,
                collectionsWithRetries=sum(n > 0 for n in counts) if counts else None)


def milestones(rows):
    result = {}
    for key in timing.MILESTONES:
        observations = [r["actual"][key] for r in rows if key in r.get("actual", {})]
        result[key] = dict(observedAt=interval(v["at"] for v in observations),
                           elapsedSeconds=stats(v["elapsedSeconds"] for v in observations),
                           completedStageRetries=retries(observations),
                           initialEtaAccuracy=timing.accuracy(rows, key))
    return result


def metrics(rows, wall_field):
    def total(key):
        values = [number(row[key]) for row in rows if row.get(key) is not None]
        return {"samples": len(values), "total": sum(values) if values else None}
    return dict(wallMs=total(wall_field), cpuMs=total("cpuMs"),
                peakRssBytes=max((number(r["peakRssBytes"]) for r in rows if "peakRssBytes" in r), default=None))


def aggregate(rows):
    jobs, receipts, evidence, control, pool = [], [], [], {}, {}
    stages, states = Counter(), Counter()
    total = complete = published = 0
    for row in rows:
        pk = row["pk"]
        if pk.startswith("EVIDENCE#"):
            evidence.append(row)
        elif row["sk"] == "META":
            if pk == "UPLOAD#CONTROL":
                control = row
            elif pk == "ANALYSIS#POOL":
                pool = row
            elif pk.startswith("ANALYSIS#CLEANUP#"):
                receipts.append(row)
            elif JOB.fullmatch(pk):
                jobs.append(row)
                states[row["state"] if row["state"] in STATES else "unknown"] += 1
                size = number(row["progress"]["total"])
                saved = {h: set(v) for h, v in row.get("completed", {}).items()}
                ready = {h for h, done in saved.items() if done == set(STAGES)}
                visible = set(row.get("published", []))
                check(0 < size <= 100 and len(saved) <= size and visible <= ready)
                for done in saved.values():
                    check(done <= set(STAGES))
                    stages.update(done)
                total += size
                complete += len(ready)
                published += len(visible)
    charged = sum(number(r["chargedMicros"]) for r in receipts)
    held = number(control["heldMicros"]) if control else None
    remaining = number(control["remainingMicros"]) if control else None
    confirmed = sum(r.get("vmAbsent") is True and r.get("diskAbsent") is True for r in receipts)
    pool_state = pool.get("state")
    sizes = {}
    for low, high in ((1, 9), (10, 10), (11, 49), (50, 50), (51, 99), (100, 100)):
        subset = [r for r in jobs if low <= r["progress"]["total"] <= high]
        if subset:
            label = str(low) if low == high else f"{low}-{high}"
            sizes[label] = dict(count=len(subset), milestones=milestones(subset),
                                completedStageRetries=retries(subset))
    return {
        "collections": dict(count=len(jobs), byState=dict(states),
                            acceptedAt=interval(r["createdAt"] for r in jobs),
                            progressAt=interval(r["progress"].get("updatedAt") for r in jobs),
                            lastHeartbeat=interval(r.get("heartbeatAt") for r in jobs),
                            completedStageRetries=retries(jobs),
                            milestones=milestones(jobs), byTrackCount=sizes),
        "coverage": dict(tracks=total, allStagesComplete=complete, published=published,
                         requiredResults=total * len(STAGES), completedResults=sum(stages.values()),
                         byStage={s: stages[s] for s in STAGES}),
        "work": dict(jobCounters=metrics(jobs, "workerMs"), evidenceReceipts=len(evidence),
                     evidenceCounters=metrics([r.get("metrics", {}) for r in evidence], "wallMs"),
                     evidenceFinishedAt=interval(r.get("finishedAt") for r in evidence),
                     interpretation="Overlapping views of stage work. Do not add them or infer CPU from wall time."),
        "cleanup": dict(receipts=len(receipts), vmAndDiskConfirmedAbsentAtSettlement=confirmed,
                        startedAt=interval(r["started"] for r in receipts),
                        settledAt=interval(r["at"] for r in receipts),
                        poolState=pool_state if pool_state in ("running", "idle", "blocked", "launching", "deleting")
                        else "unknown"),
        "estimatedTrialLedgerUsdMicros": dict(charged=charged, held=held, remaining=remaining,
                                              available=remaining - held if control else None,
                                              poolPortionOfHeld=number(pool["held"]) if "held" in pool else None),
        "unknownBilledCosts": ["GCP posted compute, disk and network", "AWS compute, database, storage and transfer"],
        "currentCloudResources": {"status": "unknown"},
    }


def scan(table):
    args = dict(ConsistentRead=True, Limit=100,
                FilterExpression="((begins_with(#pk, :analysis) OR #pk = :control) AND #sk = :meta) "
                                 "OR begins_with(#pk, :evidence)",
                ProjectionExpression=", ".join("#" + name for name in FIELDS),
                ExpressionAttributeNames={"#" + name: name for name in FIELDS},
                ExpressionAttributeValues={":analysis": "ANALYSIS#", ":control": "UPLOAD#CONTROL",
                                           ":meta": "META", ":evidence": "EVIDENCE#"})
    while True:
        page = table.scan(**args)
        yield from page.get("Items", ())
        if not page.get("LastEvaluatedKey"):
            return
        args["ExclusiveStartKey"] = page["LastEvaluatedKey"]


def presence(session, stack, project, run=subprocess.run):
    """Require a second, independent project binding from the installed analysis stack."""
    check(re.fullmatch("resonant-[a-z0-9-]{1,100}", stack) and re.fullmatch("[a-z][a-z0-9-]{4,28}[a-z0-9]", project))
    selected, = session.client("cloudformation").describe_stacks(StackName=stack)["Stacks"]
    params = {p["ParameterKey"]: p["ParameterValue"] for p in selected["Parameters"]}
    check(params["StateTable"] == TABLE and params["Project"] == project)
    counts = {}
    for kind in ("instances", "disks"):
        result = run(["gcloud", "compute", kind, "list", "--project", project, "--quiet",
                      "--filter=labels.component=resonant-analysis", "--format=json(labels.component)"],
                     text=True, capture_output=True, timeout=45, check=True)
        check(not result.stderr.strip())
        items = json.loads(result.stdout)
        check(isinstance(items, list) and all(i["labels"]["component"] == "resonant-analysis" for i in items))
        counts[kind] = len(items)
    return {"status": "checked", "scope": "resonant-analysis label, all zones", **counts}


def report(session, target, stack=None, project=None):
    check(session.profile_name == target["profile"] == PROFILE and session.region_name == target["region"] == REGION)
    account = target["account_id"]
    check(re.fullmatch("[0-9]{12}", account) and session.client("sts").get_caller_identity()["Account"] == account)
    started = int(time.time())
    result = aggregate(scan(session.resource("dynamodb").Table(TABLE)))
    result["readWindow"] = dict(startedUtc=utc(started), finishedUtc=utc(int(time.time())),
                                consistency="Consistent per item. The scan is not an atomic snapshot.")
    if stack and project:
        try:
            result["currentCloudResources"] = presence(session, stack, project)
        except Exception:
            result["currentCloudResources"] = {"status": "unknown", "reason": "Project binding or list check failed"}
    return result


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", type=Path, default=ROOT / "output/cloud-preparation/aws-target.json",
                        help="Private AWS profile, region and account record")
    parser.add_argument("--analysis-stack", help="Optional installed analysis stack to validate the project")
    parser.add_argument("--gcp-project", help="Optional exact project for a read-only labeled VM and disk count")
    args = parser.parse_args()
    if bool(args.analysis_stack) != bool(args.gcp_project):
        parser.error("Supply both --analysis-stack and --gcp-project for a cloud presence check")
    try:
        import boto3
        target = json.loads(args.target.read_bytes())
        session = boto3.Session(profile_name=PROFILE, region_name=REGION)
        result = report(session, target, args.analysis_stack, args.gcp_project)
        print(json.dumps(result, indent=2, sort_keys=True, allow_nan=False))
    except Exception:
        raise SystemExit("Private report unavailable. Verify the account, read permissions and ledger format.") from None


if __name__ == "__main__":
    main()

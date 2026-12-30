"""Minute-tick capacity controller. Finalize billing only after VM and disk absence."""
from uuid import uuid4

from . import timing
from .artifacts import DRAIN, require
from .queue import CONTROL, POOL, eligible, candidates

# Conservative trial estimate. VM, disk and IPv4 were $0.76973 per hour.
# Add headroom for setup, requests and network before granting any compute.
MICROS_PER_SECOND = 250
FIXED_MICROS = 40_000
CLEANUP = 180
MAX_SECONDS = 5 * 3600
MAX_CREDITS = 30_000_000


def funded(c, now):
    # BillingEnabled alone does not establish a free trial or available credit.
    # Fail closed absent a fresh operator attestation of trial-only billing.
    return (eligible(c, now) and c.get("trialOnly") is True
            and now - 86400 < c.get("verifiedAt", 0) <= now
            and 0 < c["remainingMicros"] <= min(MAX_CREDITS, c.get("trialCreditsMicros", 0)))


def estimate(seconds):
    return FIXED_MICROS + (max(60, seconds) + CLEANUP) * MICROS_PER_SECOND


def reserve(previous, rows, control, now):
    if not funded(control, now) or previous.get("state", "idle") != "idle":
        return None
    # Transfer held collection reservations rather than charging them twice.
    # More jobs can join the running pool without extending its hard bound.
    selected = [r for r in rows if next(candidates(r, set()), None)][:90]
    if not selected:
        return None
    covered = sum(r["reservedMicros"] for r in selected)
    require(0 <= covered <= control["heldMicros"])
    available = control["remainingMicros"] - control["heldMicros"] + covered
    seconds = min(MAX_SECONDS, control["expiry"] - now - CLEANUP,
                  (available - FIXED_MICROS) // MICROS_PER_SECOND - CLEANUP)
    if seconds < DRAIN + 600:
        return None
    token = str(uuid4())
    hold = max(covered, estimate(seconds))
    pool = dict(pk=POOL, sk="META", state="launching", started=now, deadline=now + seconds,
                requestId=token, instance="resonant-trial-" + token, leases={}, held=hold,
                turns=previous.get("turns", {}), counter=previous.get("counter", 0),
                failures=previous.get("failures", 0))
    if "revision" in previous:
        pool["revision"] = previous["revision"]
    for row in selected:
        row["reservedMicros"] = 0
    timing.summarize(selected, pool, now)
    return pool, selected, hold - covered


def balance(db, c, held_delta, charged, launch=False):
    names = ["heldMicros", "remainingMicros"]
    if launch:
        names += ["enabled", "dispatch", "expiry", "trialOnly", "verifiedAt", "trialCreditsMicros"]
    attrs = {f"#{i}": name for i, name in enumerate(names)}
    values = {f":v{i}": c[name] for i, name in enumerate(names)}
    values.update({":hold": held_delta, ":charge": -charged})
    require(0 <= c["heldMicros"] + held_delta <= c["remainingMicros"] - charged)
    return {"Update": dict(TableName=db.table, Key=db.encode(dict(pk=CONTROL, sk="META")),
                           UpdateExpression="ADD heldMicros :hold, remainingMicros :charge",
                           ConditionExpression=" AND ".join(f"#{i} = :v{i}" for i in range(len(names))),
                           ExpressionAttributeNames=attrs, ExpressionAttributeValues=db.encode(values))}


def should_stop(pool, now, pending, enabled):
    if pool["deadline"] <= now:
        return True
    last = pool.get("heartbeatAt", pool["started"])
    if now - last > (240 if "heartbeatAt" in pool else 600):
        return True
    busy = any(x["until"] > now for x in pool["leases"].values())
    return not busy and (not pending or not enabled or now + DRAIN >= pool["deadline"])


def tick(db, cloud, now):
    pool = db.get(POOL)
    control = db.get(CONTROL)
    if pool.get("state", "idle") == "idle":
        if not funded(control, now):
            return "paused"
        proposal = reserve(pool, db.jobs(), control, now)
        if not proposal:
            return "idle"
        pool, jobs, delta = proposal
        cloud.preflight()
        db.commit(pool, *jobs, extra=[balance(db, control, delta, 0, launch=True)])
        pool = db.get(POOL)
    if pool["state"] == "blocked":
        return "blocked"
    name = pool["instance"]
    instance, disk = cloud.resources(name)
    if pool["state"] == "launching":
        if not instance and now - pool["started"] < 300 and funded(control, now):
            if not pool.get("requested"):
                pool["requested"] = now
                db.commit(pool)
                cloud.start(pool, now)
            return "launching"
        if instance and cloud.valid(instance, pool):
            pool.update(state="running", observed=now)
            db.commit(pool)
            return "running"
        pool.update(state="deleting", unhealthy=True)
        db.commit(pool)
        return "deleting"
    if pool["state"] == "running":
        healthy = instance and cloud.valid(instance, pool)
        jobs = db.jobs()
        pending = any(next(candidates(row, set()), None) for row in jobs)
        if healthy and not should_stop(pool, now, pending, funded(control, now)):
            # Refresh queued owners and long, uninterrupted stage estimates.
            stale = [r for r in jobs if r["state"] in ("running", "queued")
                     and now - r.get("progress", {}).get("updatedAt", 0) >= 60]
            if stale:
                timing.summarize(jobs, pool, now)
                for row in stale:
                    db.commit(row)
            return "running"
        unhealthy = bool(not healthy or (pending and now - pool.get("heartbeatAt", pool["started"]) > 240))
        pool.update(state="deleting", unhealthy=unhealthy)
        db.commit(pool)
        # Persist retirement first. Concurrent status changes must never delay deletion.
        for row in jobs:
            if row["state"] in ("running", "queued"):
                timing.record(row, now, reason="offline" if unhealthy else "paused")
                db.commit(row)
        return "deleting"
    require(pool["state"] == "deleting")
    if instance or disk:
        cloud.delete(name, instance, disk)
        return "deleting"
    # Never settle an ambiguous create immediately. Wait for the native bound
    # if its operation could have been accepted but not yet observed.
    if pool.get("requested") and not pool.get("observed") and now < pool["deadline"] + CLEANUP:
        return "awaiting-absence"
    seconds = min(now, pool["deadline"]) - pool["started"]
    charge = min(pool["held"], estimate(seconds))
    failures = pool["failures"] + 1 if pool.get("unhealthy") else 0
    state = "blocked" if failures >= 2 else "idle"
    receipt = dict(pk="ANALYSIS#CLEANUP#" + name, sk="META", vmAbsent=True, diskAbsent=True,
                   at=now, started=pool["started"], deadline=pool["deadline"], chargedMicros=charge)
    fresh = {k: pool[k] for k in ("pk", "sk", "revision", "turns", "counter")}
    fresh.update(state=state, failures=failures)
    db.commit(fresh, receipt, extra=[balance(db, control, -pool["held"], charge)])
    return state

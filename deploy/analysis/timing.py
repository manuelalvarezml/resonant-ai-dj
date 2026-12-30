"""Queue-aware planning estimates. The ranges are not production guarantees."""
from collections import Counter, deque
import heapq
import math
from statistics import median

from .artifacts import DRAIN, PLAYLIST, STAGES

SLOTS = 4
SETUP = 206
# Historical CPU measurements, in the same order as the eleven PlaylistIQ stages.
MEAN = dict(zip(PLAYLIST, (.65, 5.15, 10, 4.19, 16.14, 15.25, 26.46, 2.87, 4.86, 21, 115)))
TOTAL = sum(MEAN.values())
STRUCTURE = ("allin1",)
MILESTONES = ("firstTrack", "firstTen", "remaining")


def chain_seconds(track, chain, saved):
    minutes = track["durationMs"] / 60000
    if chain == STRUCTURE:
        return 0 if "allin1" in saved else max(20, -7 + 36.6 * minutes) * 1.005
    return (119 + 29.2 * minutes) * 1.02 * sum(MEAN[s] for s in PLAYLIST if s not in saved) / TOTAL


def chains(row):
    """Same ordered first ten and longest remaining tasks for dispatch and forecasting."""
    tail = []
    for i, track in enumerate(row["job"]["tracks"]):
        h = track["sha256"]
        saved = row.get("completed", {}).get(h, [])
        for chain in (PLAYLIST, STRUCTURE):
            stage = next((s for s in chain if s not in saved), None)
            if not stage:
                continue
            seconds = chain_seconds(track, chain, saved)
            item = (track, stage, seconds)
            if i < 10:
                yield item
            else:
                tail.append(item)
    yield from sorted(tail, key=lambda item: -item[2])


def simulate(rows, pool, now):
    """Model the two independent chains per track under the current account shares.

    The real scheduler may rebalance between stages within each chain. Replan
    after every completed stage instead of assuming a permanent slot division.
    """
    cold = pool.get("state") == "launching" or not pool.get("heartbeatAt")
    startup = max(0, SETUP - (now - pool.get("started", now))) if cold else 0
    deadline = pool.get("deadline", now + 18000) - DRAIN - now
    leases = {(v["pk"], v["sha256"], v["stage"]): v["startedAt"]
              for v in pool.get("leases", {}).values() if v["until"] > now}
    work, finish, owners, last, active, heap = {}, {}, {}, {}, Counter(), []
    turns = pool.get("turns", {}).copy()
    counter = pool.get("counter", 0)
    for row in rows:
        if row["state"] not in ("queued", "running"):
            continue
        pk = row["pk"]
        owners[pk] = row["job"]["owner"]
        finish[pk] = {}
        last[pk] = row.get("lastTurn", 0)
        work[pk] = deque()
        for track, stage, seconds in chains(row):
            h = track["sha256"]
            start = leases.get((pk, h, stage))
            if start is None:
                work[pk].append((h, seconds))
            else:
                active[owners[pk]] += 1
                heapq.heappush(heap, (max(1, seconds - (now - start)), pk, h))
    for _ in range(len(heap), SLOTS):
        heapq.heappush(heap, (startup, "", ""))
    remaining = {pk for pk, jobs in work.items() if jobs}
    while heap:
        free, previous, track = heapq.heappop(heap)
        if previous:
            active[owners[previous]] -= 1
            # The maximum of both chains is the earliest usable time.
            finish[previous][track] = free
        if not remaining:
            continue
        pk = min(remaining, key=lambda k: (active[owners[k]], turns.get(owners[k], 0), last[k], k))
        owner = owners[pk]
        counter += 1
        turns[owner] = last[pk] = counter
        h, seconds = work[pk].popleft()
        if not work[pk]:
            remaining.remove(pk)
        active[owner] += 1
        heapq.heappush(heap, (free + seconds, pk, h))
    predictions = {}
    for pk, ready in finish.items():
        def total(delay, deadline=deadline):
            # Account for a replacement and cleanup after each native window.
            extra = max(0, math.ceil((delay - deadline) / (18000 - DRAIN)))
            return math.ceil(delay + 45 + extra * (SETUP + 60))
        ordered = sorted(ready.values())
        if ordered:
            predictions[pk] = (ordered, total)
    return predictions


def summarize(rows, pool, now):
    predictions = simulate(rows, pool, now)
    for row in rows:
        if row["state"] not in ("queued", "running"):
            continue
        profile = predictions.get(row["pk"])
        if profile:
            times, elapsed = profile
            left = len(row["job"]["tracks"]) - len(row.get("published", []))
            target = min(10, len(row["job"]["tracks"])) - len(row.get("published", []))
            # Verified tracks awaiting the publisher still count as unavailable.
            pending = left - len(times)
            target = max(0, target - pending)
            values = dict(firstTrack=elapsed(times[0]) if not pending else None,
                          firstTen=elapsed(times[target - 1]) if target else None,
                          remaining=elapsed(times[-1]))
            record(row, now, values, len(rows), pool["state"] == "launching")
        else:
            record(row, now)


def bounds(seconds, count):
    # Initial uncertainty from the 5,000-collection model, with a floor for
    # short uploads and the asynchronous publication interval.
    if not seconds:
        return [0, 0] if seconds == 0 else None
    margin = max(90, round(seconds * .31 / math.sqrt(max(1, count))))
    return [max(0, seconds - margin), seconds + margin]


def track_retries(row):
    """Count completed stage retries, even when success clears the failure.

    Queue completion records every outcome in the same transaction as this
    update. A repeated progress refresh never counts a second attempt. A
    conflict stores a terminal attempt number, not three actual failures.
    """
    if "retryCount" not in row and row.get("progress", {}).get("ready", 0) > 0:
        return  # Older imports with unknown history.
    count = row.get("retryCount", 0)
    previous = row.pop("retryPending", {})
    pending = {}
    for h, stages in row.get("failures", {}).items():
        for stage, failure in stages.items():
            attempts = failure["attempts"]
            before = previous.get(h, {}).get(stage)
            if before is not None and attempts > before:
                count += 1
            pending.setdefault(h, {})[stage] = attempts
    for h, stages in previous.items():
        count += len(set(stages).intersection(row.get("completed", {}).get(h, ())))
    if pending:
        row["retryPending"] = pending
    row["retryCount"] = count


def record(row, now, values=None, depth=1, cold=False, reason=None):
    tracks = row["job"]["tracks"]
    ready = len(row.get("published", []))
    old = row.get("progress", {})
    track_retries(row)
    created = row.get("createdAt", now)
    result = dict(ready=ready, total=len(tracks), state=row["state"], updatedAt=now,
                  elapsedSeconds=max(0, now - created),
                  workerSeconds=round(row.get("workerMs", 0) / 1000),
                  peakRssBytes=row.get("peakRssBytes", 0))
    if row["state"] in ("review", "publishing"):
        reason = row["state"]
    elif row.get("failures"):
        reason = "retry"
    elif values is None and not reason and row["state"] != "complete":
        remaining = old.get("remainingSeconds")
        if remaining and now - old["updatedAt"] < 150:
            values = {k: max(1, old[k + "Seconds"] - now + old["updatedAt"])
                      if old.get(k + "Seconds") else None for k in MILESTONES}
        else:
            reason = "waiting"
    result["delayReason"] = reason
    for name, target in zip(MILESTONES, (1, min(len(tracks), 10), len(tracks))):
        seconds = (values or {}).get(name) if not reason else None
        if ready >= target:
            seconds = 0
        window = bounds(seconds, target - ready)
        result[name + "Seconds"] = seconds
        result[name + "Range"] = window
        # Keep a bounded audit across retries and VM restarts. Never move the
        # original prediction forward as new results arrive.
        history = row.setdefault("forecasts", {}).setdefault(name, {})
        if seconds and values and ready < target:
            milestone = str(min(3, ready * 4 // target))
            history.setdefault(milestone, dict(at=now, slots=SLOTS, collections=depth,
                                                cold=cold, ready=ready, seconds=seconds,
                                                audioMs=sum(t["durationMs"] for t in tracks),
                                                window=window))
        if ready >= target:
            actuals = row.setdefault("actual", {})
            if name not in actuals:
                if old.get("ready", 0) >= target:
                    continue  # The publication predates this measurement.
                actuals[name] = dict(at=now, elapsedSeconds=now - created)
                if "retryCount" in row:
                    actuals[name]["retryCount"] = row["retryCount"]
            for saved in history.values():
                actual = row["actual"][name]["at"] - saved["at"]
                saved.update(actualSeconds=actual, errorSeconds=actual - saved["seconds"],
                             withinRange=saved["window"][0] <= actual <= saved["window"][1])
    row["progress"] = result
    return result


def accuracy(rows, milestone="remaining"):
    """Aggregate private launch predictions without exposing owners or sources."""
    observed = [r.get("forecasts", {}).get(milestone, {}).get("0", {}) for r in rows]
    measured = [v for v in observed if "errorSeconds" in v]
    if not measured:
        return {"samples": 0}
    errors = [abs(int(v["errorSeconds"])) for v in measured]
    return dict(samples=len(measured), late=sum(v["errorSeconds"] > 0 for v in measured),
                meanAbsoluteErrorSeconds=round(sum(errors) / len(measured)),
                medianAbsoluteErrorSeconds=median(errors),
                withinRangePercent=round(100 * sum(v["withinRange"] for v in measured) / len(measured)))

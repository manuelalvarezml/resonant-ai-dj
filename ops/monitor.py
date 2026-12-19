"""Shared public probe and Slack relay. No authentication or paid jobs."""
import json
import os
import time
from datetime import datetime, timezone
import re
import urllib.error
import urllib.request


def healthy():
    with urllib.request.urlopen("https://resonant.lat/", timeout=6) as page:
        if page.status != 200 or b"<title>Resonant" not in page.read(32768):
            return False
    try:
        with urllib.request.urlopen("https://resonant.lat/api/session", timeout=6):
            return False
    except urllib.error.HTTPError as response:
        return response.code == 401 and json.load(response).get("error") == "Sign in to continue."


def notify(url, text):
    if not re.fullmatch(r"https://hooks.slack.com/services/[A-Za-z0-9_/-]+", url):
        raise ValueError("Invalid Slack endpoint")
    request = urllib.request.Request(url, json.dumps({"text": text}).encode(),
                                     {"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(request, timeout=6) as response:
            if response.read().strip() != b"ok":
                raise ValueError()
    except Exception:
        raise RuntimeError("Slack delivery failed") from None


def message(detail):
    name = detail["alarmName"]
    if name.startswith("resonant-runtime-FailureQueue-"):
        return  # Scheduled tracker covers arrivals and confirmed empty samples.
    before = detail["previousState"]["value"]
    state = detail["state"]["value"]
    if before == state:
        return
    if state == "ALARM":
        return f"🔴 Resonant · {name} · alarm in us-east-2"
    if before == "ALARM" and state == "OK":
        label = "Site and API recovered" if name == "resonant-availability" else "Alarm cleared"
        return f"🟢 Resonant · {name} · {label}"



STATE = "/resonant/ops/queue-checkpoint"
COUNTS = ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible",
          "ApproximateNumberOfMessagesDelayed"]


def transition(previous, depth, sent, cutoff):
    """Compare overlapping five-minute buckets. Never drop data on a sparse read."""
    known = {k: v for k, v in previous.get("sent", {}).items() if int(k) >= cutoff}
    arrivals = 0
    for stamp, count in sent.items():
        if int(stamp) >= cutoff and count > known.get(stamp, 0):
            arrivals += count - known.get(stamp, 0)
            known[stamp] = count

    pending = previous.get("pending", 0)
    empty = depth == 0 and pending and not arrivals
    cleared = bool(empty and previous.get("empty"))
    texts = []
    if arrivals:
        label = "New failure" if arrivals == 1 else f"{arrivals} new failures"
        texts.append(f"🔴 {label} · check playlist and mix worker logs in us-east-2")
    if depth and (depth != pending or arrivals):
        texts.append(f"🟠 Unresolved failures · approximately {depth} in the queue")
    if cleared:
        texts.append("🟢 Queue cleared · two empty checks. Previous jobs may have expired.")
    state = dict(pending=0 if cleared else depth or pending or arrivals,
                 empty=bool(empty and not cleared), sent=known)
    return state, texts


def poll_queue(sqs, cloudwatch, ssm, url, now):
    try:
        prior = json.loads(ssm.get_parameter(Name=STATE)["Parameter"]["Value"])
    except ssm.exceptions.ParameterNotFound:
        prior = {}
    # One sample per interval even if EventBridge delivers the event twice.
    tick = now // 300 * 300
    if tick <= prior.get("tick", 0):
        return {"duplicate": True}
    counts = sqs.get_queue_attributes(QueueUrl=url, AttributeNames=COUNTS)["Attributes"]
    depth = sum(int(counts[name]) for name in COUNTS)
    cutoff = tick - 12 * 3600
    data = cloudwatch.get_metric_statistics(
        Namespace="AWS/SQS", MetricName="NumberOfMessagesSent", Statistics=["Sum"],
        Dimensions=[dict(Name="QueueName", Value=url.rsplit("/", 1)[1])],
        StartTime=datetime.fromtimestamp(cutoff, timezone.utc),
        EndTime=datetime.fromtimestamp(now + 1, timezone.utc), Period=300)
    sent = {str(int(row["Timestamp"].timestamp())): int(row["Sum"])
            for row in data["Datapoints"] if row["Sum"]}
    state, texts = transition(prior, depth, sent, cutoff)
    if texts:
        post(ssm, "Resonant · " + "\n".join(texts))
    state["tick"] = tick
    ssm.put_parameter(Name=STATE, Type="String", Overwrite=True,
                      Value=json.dumps(state, separators=(",", ":")))
    return {"depth": depth, "notifications": len(texts)}


def post(ssm, text):
    url = ssm.get_parameter(Name="/resonant/ops/slack", WithDecryption=True)["Parameter"]["Value"]
    notify(url, text)


def drill(ssm):
    # Never touch production queue data or checkpoints during a delivery test.
    state = {"pending": 1}
    for depth in (2, 2, 0, 0):
        state, texts = transition(state, depth, {"300": 1}, 0)
        if texts:
            post(ssm, "TEST ONLY · Resonant · " + "\n".join(texts))
    return {"drill": "complete"}


def handler(event, context):
    import boto3
    if event.get("task") == "queue-drill":
        return drill(boto3.client("ssm"))
    if event.get("task") == "queue":
        return poll_queue(boto3.client("sqs"), boto3.client("cloudwatch"),
                          boto3.client("ssm"), os.environ["QUEUE_URL"], int(time.time()))
    if event.get("source") == "aws.events":
        try:
            ok = healthy()
        except Exception:
            ok = False
        boto3.client("cloudwatch").put_metric_data(
            Namespace="Resonant", MetricData=[dict(MetricName="Available", Value=int(ok))])
        return {"healthy": ok}
    text = message(event["detail"])
    if text:
        post(boto3.client("ssm"), text)

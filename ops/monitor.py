"""Shared public probe and Slack relay. No authentication or paid jobs."""
import json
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
    before = detail["previousState"]["value"]
    state = detail["state"]["value"]
    if before == state:
        return
    if state == "ALARM":
        return f"🔴 Resonant · {name} · alarm in us-east-2"
    if before == "ALARM" and state == "OK":
        label = "Site and API recovered" if name == "resonant-availability" else "Alarm cleared"
        return f"🟢 Resonant · {name} · {label}"


def handler(event, context):
    import boto3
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
        url = boto3.client("ssm").get_parameter(
            Name="/resonant/ops/slack", WithDecryption=True)["Parameter"]["Value"]
        notify(url, text)

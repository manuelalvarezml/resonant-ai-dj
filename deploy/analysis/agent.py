"""Four independent Linux slots. IAM federation grants only broker invocation."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import random
import sys
import tempfile
from threading import Event, Thread
import time

from . import artifacts as a
from .inference import infer


def metadata(path):
    import requests
    response = requests.get("http://metadata.google.internal/computeMetadata/v1/instance/" + path,
                            headers={"Metadata-Flavor": "Google"}, timeout=5)
    response.raise_for_status()
    return response.text


class Broker:
    def __init__(self, slot):
        self.slot = slot
        self.run = metadata("attributes/resonant-run")
        self.arn = metadata("attributes/resonant-broker")
        self.role = metadata("attributes/resonant-role")
        self.until = 0

    def __call__(self, action, **kwargs):
        import json
        if time.time() > self.until:
            import boto3
            from botocore import UNSIGNED
            from botocore.config import Config
            from urllib.parse import quote
            region = "us-east-2"
            token = metadata("service-accounts/default/identity?audience=" + quote(self.arn, safe=""))
            sts = boto3.client("sts", region_name=region, config=Config(signature_version=UNSIGNED))
            creds = sts.assume_role_with_web_identity(RoleArn=self.role, RoleSessionName="analysis-" + self.run,
                DurationSeconds=900, WebIdentityToken=token)["Credentials"]
            self.client = boto3.client("lambda", region_name=region, aws_access_key_id=creds["AccessKeyId"],
                                      aws_secret_access_key=creds["SecretAccessKey"],
                                      aws_session_token=creds["SessionToken"])
            self.until = time.time() + 720
        event = dict(action=action, run=self.run, slot=self.slot, **kwargs)
        reply = self.client.invoke(FunctionName=self.arn, Payload=a.encode(event))
        if reply.get("FunctionError"):
            raise RuntimeError("Private dispatcher unavailable")
        return json.loads(reply["Payload"].read())


class Grant:
    def __init__(self, grant):
        self.grant = grant

    def get(self, name):
        import requests
        a.require(name == a.key(self.grant["task"]))
        with requests.get(self.grant["read"], timeout=45, allow_redirects=False, stream=True) as r:
            if r.status_code == 404:
                return None
            if r.status_code != 200:
                raise OSError("Result read failed")
            return r.raw.read(a.MAX_ARTIFACT + 1), r.headers.get("x-amz-version-id")

    def create(self, name, raw):
        import requests
        a.require(name == a.key(self.grant["task"]))
        with requests.put(self.grant["write"], data=raw, headers={"If-None-Match": "*"},
                          timeout=60, allow_redirects=False) as r:
            if r.status_code not in (200, 412):
                raise OSError("Result transfer failed")
            return r.status_code == 200

    def source(self, target):
        import requests
        size = self.grant["track"]["bytes"]
        with requests.get(self.grant["source"], timeout=60, allow_redirects=False, stream=True) as r:
            a.require(r.status_code == 200 and int(r.headers["Content-Length"]) == size
                      and r.headers["x-amz-version-id"] == self.grant["track"]["versionId"])
            with target.open("xb") as out:
                for block in r.iter_content(1024**2):
                    a.require(out.tell() + len(block) <= size)
                    out.write(block)


def lane(slot):
    with tempfile.TemporaryDirectory(prefix="analysis-input-") as name:
        run_lane(slot, Path(name))


def run_lane(slot, cache):
    broker = Broker(slot)
    while True:
        try:
            grant = broker("claim")
            if "task" not in grant:
                if grant.get("wait"):
                    for old in cache.iterdir():
                        old.unlink()
                time.sleep(random.uniform(2, 6) if grant.get("wait") else .1)
                continue
            store, stop = Grant(grant), Event()

            def refresh():
                while not stop.wait(35):
                    try:
                        broker("heartbeat", token=grant["token"])
                    except Exception:
                        continue  # Lease fencing still applies to the final ACK.

            thread = Thread(target=refresh, daemon=True)
            thread.start()
            error = None
            try:
                t, track = grant["task"], grant["track"]
                def fetch(path):
                    # Retain at most one active version per slot. Never share
                    # decrypted source bytes or caches across different owners.
                    current = cache / a.sha(a.encode([t["owner"], t["sha256"], track["versionId"]]))
                    for old in cache.iterdir():
                        if old != current:
                            old.unlink()
                    if current.exists():
                        os.link(current, path)
                    else:
                        store.source(path)
                        os.link(path, current)
                a.process(t, track["durationMs"], store, lambda: infer(t, track, fetch))
            except a.Conflict:
                error = "conflict"
            except TimeoutError:
                error = "timeout"
            except OSError:
                error = "transport"
            except Exception:
                error = "estimator"
            finally:
                stop.set()
                thread.join()
            broker("finish", token=grant["token"], error=error)
        except Exception:
            time.sleep(random.uniform(2, 6))


if __name__ == "__main__":
    if sys.platform != "linux":
        raise SystemExit("Linux image required")
    from .preflight import verify_image
    verify_image()
    with ThreadPoolExecutor(max_workers=4) as workers:
        list(workers.map(lane, range(4)))

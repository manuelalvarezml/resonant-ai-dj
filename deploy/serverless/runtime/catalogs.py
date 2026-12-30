"""Pinned, private library bindings shared by the two engine images.

The policy ships in the image. Neither request parameters nor stored jobs
supply a bucket, an object key, or a fallback catalog.
"""
from dataclasses import dataclass
import hashlib
import json
from pathlib import Path
import re
import tempfile


SHA = re.compile("[a-f0-9]{64}")
USER = re.compile("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")


@dataclass(frozen=True)
class Policy:
    personal: str
    default: str = ""
    owner: str = ""
    upload_bucket: str = ""

    @classmethod
    def load(cls, personal, path=Path("/opt/resonant/library-policy.json")):
        try:
            doc = json.loads(path.read_bytes())
        except FileNotFoundError:
            # Prior to activation only the original owner-only API admits jobs.
            return cls(personal)
        if (set(doc) - {"uploadBucket"} != {"defaultReleaseId", "personalUserId"}
                or ("uploadBucket" in doc and not re.fullmatch("resonant-uploads-[0-9]{12}-us-east-2", doc["uploadBucket"]))
                or not SHA.fullmatch(doc["defaultReleaseId"]) or not USER.fullmatch(doc["personalUserId"])
                or not SHA.fullmatch(personal) or personal == doc["defaultReleaseId"]):
            raise ValueError("Invalid engine library configuration")
        return cls(personal, doc["defaultReleaseId"], doc["personalUserId"], doc.get("uploadBucket", ""))

    def admits(self, release):
        return release == self.personal or bool(self.default and isinstance(release, str) and SHA.fullmatch(release))

    def bind(self, job):
        release = job["releaseId"]
        if self.default and USER.fullmatch(job.get("owner") or ""):
            if release == self.default and job.get("libraryId") == "default":
                return "default"
            if (release not in (self.personal, self.default) and self.admits(release)
                    and job.get("libraryId") == "personal"):
                return "uploaded"
            if (release == self.personal and job["owner"] == self.owner
                    and job.get("libraryId", "personal") == "personal"):
                return "personal"
        elif not self.default and release == self.personal and "libraryId" not in job:
            return "personal"
        raise ValueError("Job is not bound to an authorized catalog")


def _read(client, bucket, key, digest, limit, cache):
    path = Path(cache) / ("resonant-catalog-" + digest)
    try:
        if path.stat().st_size <= limit:
            raw = path.read_bytes()
            if hashlib.sha256(raw).hexdigest() == digest:
                return json.loads(raw)
    except FileNotFoundError:
        pass
    response = client.get_object(Bucket=bucket, Key=key)
    body = response["Body"]
    try:
        if not 0 < response["ContentLength"] <= limit:
            raise ValueError("Unexpected catalog size")
        raw = body.read(limit + 1)
    finally:
        body.close()
    if len(raw) != response["ContentLength"] or hashlib.sha256(raw).hexdigest() != digest:
        raise ValueError("Engine catalog checksum mismatch")
    with tempfile.NamedTemporaryFile(dir=cache, delete=False) as file:
        tmp = Path(file.name)
        try:
            file.write(raw)
            file.close()
            tmp.replace(path)
        finally:
            tmp.unlink(missing_ok=True)
    return json.loads(raw)


def load_engine(client, bucket, release, engine, cache="/tmp"):
    if not SHA.fullmatch(release) or engine not in ("planner", "dj"):
        raise ValueError("Invalid engine binding")
    base = "catalogs/" + release + "/"
    index = _read(client, bucket, base + "index.json", release, 65536, cache)
    ref = index["engines"][engine]
    audio = index["audio"]
    if (index["schema"] != "resonant/default-index/1" or index["libraryId"] != "default"
            or len(audio) != 100 or any(not SHA.fullmatch(h) or type(n) is not int or n <= 0
                                        for h, n in audio.items())
            or not SHA.fullmatch(ref["sha256"]) or not 0 < ref["bytes"] <= 32 * 1024**2):
        raise ValueError("Invalid engine index")
    data = _read(client, bucket, base + engine + ".json", ref["sha256"], ref["bytes"], cache)
    return index, data


def default_mix(client, bucket, release, cache="/tmp"):
    index, rows = load_engine(client, bucket, release, "dj", cache)
    audio = index["audio"]
    if len(rows) != len(audio) or {r["id"] for r in rows} != audio.keys():
        raise ValueError("Mix catalog inventory mismatch")
    result = {}
    for row in rows:
        h = row["id"]
        if row["sha256"] != h or not row["sections"]:
            raise ValueError("Mix evidence source mismatch")
        result[h] = dict(row, bytes=audio[h], object_key=f"library/catalogs/{release}/media/{h}.mp3")
    return result


def personal_engine(client, bucket, release, owner, engine, cache="/tmp"):
    if (not SHA.fullmatch(release) or not USER.fullmatch(owner) or engine not in ("planner", "dj")):
        raise ValueError("Invalid account binding")
    base = "catalogs/" + release + "/"
    index = _read(client, bucket, base + "index.json", release, 65536, cache)
    if (index["schema"] != "resonant/personal-index/1" or index["libraryId"] != "personal"
            or index["owner"] != owner or not 0 < len(index["audio"]) <= 100):
        raise ValueError("Invalid personal engine index")
    ref = index["engines"][engine]
    if not SHA.fullmatch(ref["sha256"]) or not 0 < ref["bytes"] <= 32 * 1024**2:
        raise ValueError("Invalid engine reference")
    # Personal revisions change frequently. Never leave a sequence of private
    # snapshots accumulating on a reused Lambda filesystem.
    with tempfile.TemporaryDirectory(dir=cache) as temp:
        rows = _read(client, bucket, base + engine + ".json", ref["sha256"], ref["bytes"], temp)
    if len(rows) != len(index["audio"]) or {r["id"] for r in rows} != index["audio"].keys():
        raise ValueError("Invalid private inventory")
    for row in rows:
        h = row["id"]
        if not SHA.fullmatch(h) or row["sha256"] != h:
            raise ValueError("Invalid track identity")
        if engine == "dj":
            parts = row["object_key"].split("/")
            if (len(parts) != 4 or not USER.fullmatch(parts[2])
                    or parts != ["accepted", owner, parts[2], h + ".mp3"]
                    or index["audio"][h] != row["bytes"] or not row["sections"]
                    or not row["version_id"] or row["version_id"] == "null"):
                raise ValueError("Invalid private media binding")
    return index, {r["id"]: r for r in rows}

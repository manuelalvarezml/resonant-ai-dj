"""Operator-approved catalog promotion. GitHub cannot write the approval or the bundles."""
import io
import json
import re
import uuid
import zipfile
from .build import encode, require, sha

APPROVAL = "production/catalogs/approval.json"
OWNER = "owner-only"
DUAL = "default-personal"


def digest(value):
    return isinstance(value, str) and re.fullmatch("[0-9a-f]{64}", value)


def policy(state):
    selected = state.get("libraryPolicy", {"mode": OWNER})
    if selected == {"mode": OWNER}:
        return None
    require(selected.get("mode") == DUAL and digest(selected.get("defaultReleaseId"))
            and selected["defaultReleaseId"] != state["release"]
            and digest(selected.get("manifestSha256")) and digest(selected.get("probe"))
            and selected["probe"] != state["probe"], "Invalid catalog policy")
    return selected


def inspect_tracks(rows, count):
    require(isinstance(rows, list) and len(rows) == count, "Unexpected library size")
    for row in rows:
        require(isinstance(row.get("id"), str) and row["id"] and digest(row.get("sha256")),
                "Invalid catalog member")
    require(len({row["id"] for row in rows}) == count and len({row["sha256"] for row in rows}) == count,
            "Ambiguous catalog members")


def promote(before, approval, archive, owner):
    """Add only the independently attested membership. Preserve the original personal entries."""
    require(not policy(before) and approval["previousRun"] == before["run"]
            and approval["commit"] == before["commit"] and approval["personalReleaseId"] == before["release"]
            and approval["personalUserId"] == owner and str(uuid.UUID(owner)) == owner,
            "Stale approval or account mismatch")
    rows = approval["tracks"]
    inspect_tracks(rows, 100)
    selected = dict(mode=DUAL, defaultReleaseId=approval["defaultReleaseId"],
                    manifestSha256=approval["manifestSha256"], probe=rows[0]["sha256"])
    policy(dict(before, libraryPolicy=selected))
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        current = json.loads(z.read("membership.json"))
    require(current["releaseId"] == before["release"] and "libraries" not in current,
            "Unexpected previous membership")
    inspect_tracks(current["tracks"], 187)
    personal = {r["sha256"] for r in current["tracks"]}
    require(before["probe"] in personal and not personal.intersection(r["sha256"] for r in rows),
            "Overlapping catalogs or missing personal probe")
    aliases = approval.get("aliases", [])
    require(all(len(pair) == 2 and pair[0] != pair[1] and set(pair) <= personal for pair in aliases),
            "Unverified owner aliases")
    membership = dict(current, aliases=aliases, dualLibrary=True, personalUserId=owner, libraries=[
        dict(id="default", releaseId=selected["defaultReleaseId"], tracks=rows),
        dict(id="personal", releaseId=before["release"], tracks=current["tracks"])])
    binding = encode(dict(personalUserId=owner, defaultReleaseId=selected["defaultReleaseId"]))
    return selected, encode(membership), binding


def install_uploads(before, approval, archive, owner):
    """Bind the independently installed converter and storage. Access stays gated in the DB."""
    selected = policy(before)
    require(selected and approval["operation"] == "install-uploads"
            and approval["previousRun"] == before["run"] and approval["commit"] == before["commit"]
            and approval["defaultReleaseId"] == selected["defaultReleaseId"], "Stale installation approval")
    with zipfile.ZipFile(io.BytesIO(archive)) as z:
        membership = json.loads(z.read("membership.json"))
    require(membership.get("dualLibrary") is True and membership["personalUserId"] == owner
            and membership["releaseId"] == before["release"]
            and membership["libraries"][0]["releaseId"] == selected["defaultReleaseId"], "Unexpected libraries")
    bucket, prepare = approval["uploadBucket"], approval["prepareAlias"]
    target = re.fullmatch("resonant-uploads-([0-9]{12})-us-east-2", bucket)
    require(target and re.fullmatch("arn:aws:lambda:us-east-2:" + target[1] +
                                    ":function:[A-Za-z0-9_-]+:live", prepare), "Unexpected upload resources")
    membership["uploadResources"] = dict(bucket=bucket, prepare=prepare)
    binding = dict(personalUserId=owner, defaultReleaseId=selected["defaultReleaseId"], uploadBucket=bucket)
    return dict(selected, uploadResources=membership["uploadResources"]), encode(membership), encode(binding)

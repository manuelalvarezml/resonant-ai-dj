"""Durable, single-writer release with compensating updates on partial failure."""
import base64
import copy
import json
import re
import traceback
from concurrent.futures import ThreadPoolExecutor
from . import build, catalog
from .build import encode, require, sha
from .bundle import unpack
from .cloud import Cloud
from .verify import verify

ACTIVE = "production/active.json"
LOCK = "production/lock.json"
HEALTH = "/resonant/production/health"


def checked(raw, expected):
    require(sha(raw) == expected, "Digest mismatch")
    return raw


def prepare(cloud, before, event):
    after = copy.deepcopy(before)
    run = event["run"]
    after.update(commit=event["sha"], run=run, source=f"production/inbox/{run}.zip", sourceHash=event["digest"])
    source = unpack(checked(cloud.read(after["source"])[0], after["sourceHash"]))
    old = unpack(checked(cloud.read(before["source"])[0], before["sourceHash"]))
    delta = build.changes(old, source)
    membership = None
    # Only a second run of the already verified main revision may promote a
    # separately installed private catalog. No switch inputs come from the ZIP.
    if before.get("commit") == event["sha"]:
        approval = json.loads(cloud.read(catalog.APPROVAL)[0])
        if approval and approval["previousRun"] == before["run"]:
            require(not any(delta.values()), "Promotion requires unchanged code")
            owner = json.loads(cloud.secret(HEALTH))["owner"]["id"]
            raw = checked(cloud.read(before["api"])[0], before["apiHash"])
            install = catalog.install_uploads if catalog.policy(before) else catalog.promote
            after["libraryPolicy"], membership, binding = install(before, approval, raw, owner)
            for name in ("mix", "worker"):
                delta[name]["library-policy.json"] = (None, binding)
    pending = {}
    profile = None

    def pointer(key):
        return checked(cloud.read(key, True)[0], before["pointers"][key]["sha"])

    if delta["web"] or "build.json" not in before["assets"]:
        def load(key):
            raw = cloud.read(f"app/releases/{before['app']}/{key}", True)[0]
            return key, checked(raw, before["assets"][key])

        with ThreadPoolExecutor(max_workers=6) as pool:
            files = dict(pool.map(load, before["assets"]))
        ident, hashes = build.app(files, delta["web"], event["sha"], lambda k: cloud.read(k)[0])
        after.update(app=ident, assets=hashes)
        if "src/profile-model.js" in delta["web"]:
            profile = files["src/profile-model.js"]
        current = pointer("library/current.json")
        require(current.count(before["app"].encode()) == 1, "Wrong library pointer")
        pending["library/current.json"] = current.replace(before["app"].encode(), ident.encode())
        pending["index.html"] = build.shell(files["index.html"], ident)

        def stage(key):
            cloud.write(f"app/releases/{ident}/{key}", files[key], True)

        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(stage, files))

    for key, pair in delta["login"].items():
        pending[key] = build.reconcile(pointer(key), *pair)
    if delta["api"] or profile is not None or membership is not None:
        raw = checked(cloud.read(before["api"])[0], before["apiHash"])
        package = build.api_package(raw, delta["api"], source, profile, membership)
        after.update(api=f"production/runs/{run}/api.zip", apiHash=sha(package))
        cloud.write(after["api"], package)
        after["aliases"]["api"] = cloud.publish("api", after, ZipFile=package)
    for service in ("worker", "mix"):
        if delta[service]:
            image = cloud.image(before["images"][service], delta[service])
            after["images"][service] = image
            after["aliases"][service] = cloud.publish(service, after, ImageUri=image)
    for key, raw in pending.items():
        after["pointers"][key] = {"sha": sha(raw)}
    return {"before": before, "after": after, "pending": {k: base64.b64encode(v).decode() for k, v in pending.items()}}


def move(cloud, journal, reverse=False):
    old, new = journal["before"], journal["after"]
    if reverse:
        old, new = new, old
    errors = []

    def change(name, op):
        try:
            op(name)
        except Exception as err:
            if not reverse:
                raise
            errors.append(type(err).__name__)

    def switch(service):
        a = cloud.alias(service)
        if a["FunctionVersion"] != new["aliases"][service]:
            require(a["FunctionVersion"] == old["aliases"][service], "Alias conflict")
            cloud.switch(service, a["RevisionId"], new["aliases"][service])

    def replace(key):
        current, etag, _ = cloud.read(key, True)
        if sha(current) == new["pointers"][key]["sha"]:
            return
        checked(current, old["pointers"][key]["sha"])
        if reverse:
            body = cloud.read(key, True, new["pointers"][key]["version"])[0]
        else:
            body = base64.b64decode(journal["pending"][key])
        cloud.write(key, checked(body, new["pointers"][key]["sha"]), True, etag)

    for service in ("worker", "mix", "api"):
        if new["aliases"][service] != old["aliases"][service]:
            change(service, switch)
    for key in journal["pending"]:
        change(key, replace)
    cloud.refresh(journal["pending"])
    require(not errors, "Recovery incomplete")


def inspect(cloud, state):
    catalog.policy(state)
    cloud.guard(state)
    for key, entry in state["pointers"].items():
        raw, _, version = cloud.read(key, True)
        checked(raw, entry["sha"])
        entry["version"] = version


def execute(cloud, event):
    run, phase = event["run"], event["phase"]
    require(re.fullmatch(r"r[0-9]+-[0-9]+", run) and re.fullmatch("[0-9a-f]{40}", event["sha"])
            and re.fullmatch("[0-9a-f]{64}", event["digest"]), "Invalid request")
    key = f"production/runs/{run}/journal.json"
    lock, token, _ = cloud.read(LOCK)
    owner = json.loads(lock)
    if phase == "stage":
        require(owner is None, "Another release is in progress")
        cloud.write(LOCK, encode({"run": run}), etag=token)
        before = json.loads(cloud.read(ACTIVE)[0])
        inspect(cloud, before)
        journal = prepare(cloud, before, event)
        cloud.write(key, encode(journal))
        lock, token, _ = cloud.read(LOCK)
        require(json.loads(lock) == {"run": run}, "Lease changed")
        cloud.write(LOCK, encode({"run": run, "ready": True}), etag=token)
        return
    if not owner or owner["run"] != run:
        require(phase == "rollback", "Lease lost")
        return
    if not owner.get("ready"):
        require(phase == "rollback", "Incomplete staging")
        cloud.write(LOCK, encode(None), etag=token)
        return
    journal = json.loads(cloud.read(key)[0])
    current, revision, _ = cloud.read(ACTIVE)
    receipt = json.loads(current)
    before, after = journal["before"], journal["after"]
    require(receipt["run"] in (before["run"], run), "Another release took over")
    if phase == "apply":
        inspect(cloud, before)
        move(cloud, journal)
        return
    if phase == "verify":
        inspect(cloud, after)
        verify(after, json.loads(cloud.secret(HEALTH)))
        inspect(cloud, after)
        cloud.write(ACTIVE, encode(after), etag=revision)
    elif phase == "rollback":
        move(cloud, journal, reverse=True)
        inspect(cloud, before)
        cloud.write(ACTIVE, encode(before), etag=revision)
    else:
        raise ValueError("Unknown phase")
    cloud.write(LOCK, encode(None), etag=token)


def handler(event, context):
    try:
        cloud = Cloud()
        if event == {"phase": "audit"}:
            current = json.loads(cloud.read(ACTIVE)[0])
            inspect(cloud, current)
            verify(current, json.loads(cloud.secret(HEALTH)))
            return "Verified"
        execute(cloud, event)
    except Exception as err:
        # Never return credentials, signed URLs, account data or response bodies to Actions.
        code = getattr(err, "response", {}).get("Error", {}).get("Code", "")
        frames = [(f.name, f.lineno) for f in traceback.extract_tb(err.__traceback__) if "/production/" in f.filename]
        print("Release error", type(err).__name__, code, frames)
        raise RuntimeError("Release phase failed") from None

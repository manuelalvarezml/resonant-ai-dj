"""Reconcile git deltas with a previously verified private release."""
import difflib
import gzip
import hashlib
import io
import json
import tarfile
import zipfile
from .bundle import MODULES, route


def require(ok, why):
    if not ok:
        raise ValueError(why)


def sha(raw):
    return hashlib.sha256(raw).hexdigest()


def encode(value):
    return json.dumps(value, sort_keys=True, separators=(",", ":")).encode()


def changes(old, new):
    result = {k: {} for k in ("web", "login", "api", "worker", "mix")}
    for name in sorted(old.keys() | new.keys()):
        if old.get(name) == new.get(name) or name.startswith(MODULES):
            continue
        service, key = route(name)
        require(service in result, "Runtime base needs a reviewed rebuild")
        require(service == "web" or name in new, "Unsafe removal from private runtime")
        result[service][key] = (old.get(name), new.get(name))
        if service == "worker" and key == "runtime/catalogs.py":
            require("deploy/serverless/mix/catalogs.py" not in new, "Conflicting catalog helper")
            result["mix"]["catalogs.py"] = result[service][key]
    return result


def reconcile(hosted, original, updated):
    if hosted in (original, updated):
        return updated
    require(None not in (original, hosted, updated), "Hosted-only file conflict")
    # Only apply hunks with an exact unique match including surrounding lines.
    a, b, live = (v.splitlines(keepends=True) for v in (original, updated, hosted))
    groups = difflib.SequenceMatcher(None, a, b, autojunk=False).get_grouped_opcodes(3)
    out, offset = [], 0
    for group in groups:
        _, i, _, j, _ = group[0]
        _, _, end, _, stop = group[-1]
        needle = a[i:end]
        positions = [k for k in range(offset, len(live)) if live[k:k+len(needle)] == needle]
        require(needle and len(positions) == 1, "Hosted edits overlap Git changes")
        out.extend(live[offset:positions[0]])
        out.extend(b[j:stop])
        offset = positions[0] + len(needle)
    return b"".join(out + live[offset:])


def review_key(key, hosted, original, updated):
    # Only a trusted operator can install resolutions. Pin *all* three
    # versions, including the previous verified hosted bytes.
    require(key.startswith("src/") and key.endswith((".js", ".css")) and
            all(isinstance(v, bytes) for v in (hosted, original, updated)), "Unsupported resolution")
    digests = [sha(raw) for raw in (hosted, original, updated)]
    return "production/reviewed/" + sha(encode([key, *digests])) + ".json"


def resolved(key, hosted, original, updated, read):
    try:
        return reconcile(hosted, original, updated)
    except ValueError:
        if not read:
            raise
    record = json.loads(read(review_key(key, hosted, original, updated)))
    require(record["key"] == key and record["hosted"] == sha(hosted) and
            record["original"] == sha(original) and record["updated"] == sha(updated),
            "Resolution does not match all input versions")
    raw = record["replacement"].encode("utf-8")
    require(0 < len(raw) <= 1024**2 and sha(raw) == record["sha256"], "Invalid private resolution")
    return raw


def app(files, delta, commit, read=None):
    for key, pair in delta.items():
        raw = resolved(key, files.get(key), *pair, read)
        if raw is None:
            files.pop(key, None)
        else:
            files[key] = raw
    files["build.json"] = encode({"commit": commit})
    require({"index.html", "config.json", "src/app.js"} <= files.keys(), "Incomplete app")
    hashes = {k: sha(v) for k, v in files.items()}
    return sha(encode(sorted(hashes.items()))), hashes


def shell(html, ident):
    prefix = b'="/app/releases/' + ident.encode() + b'/'
    result = html.replace(b'href="./', b'href' + prefix).replace(b'src="./', b'src' + prefix)
    require(prefix in result, "Unrecognized shell")
    return result


def api_package(raw, delta, source, profile, membership=None):
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        files = {name: z.read(name) for name in z.namelist() if not name.endswith("/")}
    require("membership.json" in files, "Missing membership")
    if membership is not None:
        files["membership.json"] = membership
    if "package-lock.json" in delta or "package.json" in delta:
        files = {k: v for k, v in files.items() if not k.startswith("node_modules/")}
        modules = {"node_modules/" + k[len(MODULES):]: v for k, v in source.items() if k.startswith(MODULES)}
        require(modules, "Missing dependencies")
        files.update(modules)
    for key, pair in delta.items():
        if key == "profile.mjs":
            pair = [v.replace(b"../../../packages/web-player/src/profile-model.js", b"./profile-model.js")
                    if v else v for v in pair]
        files[key] = reconcile(files.get(key), *pair)
    if profile is not None:
        files["profile-model.js"] = profile
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for key, body in sorted(files.items()):
            z.writestr(zipfile.ZipInfo(key), body, zipfile.ZIP_DEFLATED)
    return buf.getvalue()


def digest(body):
    return "sha256:" + sha(body)


def overlay(manifest, config, delta):
    require(config["architecture"] == "amd64" and len(manifest["layers"]) < 120, "Rebase required")
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w") as tar:
        for key, (_, raw) in sorted(delta.items()):
            if key == "library-policy.json":
                json.loads(raw)
            else:
                compile(raw, key, "exec")
            info = tarfile.TarInfo("opt/resonant/" + key)
            info.size = len(raw)
            tar.addfile(info, io.BytesIO(raw))
    layer = gzip.compress(buf.getvalue(), mtime=0)
    config["rootfs"]["diff_ids"].append(digest(buf.getvalue()))
    config.setdefault("history", []).append({"created_by": "COPY runtime update /opt/resonant/"})
    cfg = encode(config)
    manifest["config"].update(size=len(cfg), digest=digest(cfg))
    manifest["layers"].append(dict(mediaType=manifest["layers"][-1]["mediaType"],
                                   size=len(layer), digest=digest(layer)))
    return encode(manifest), cfg, layer

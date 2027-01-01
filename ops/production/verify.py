"""Exercise the actual site without downloading audio or starting a job."""
import json
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from http.cookies import SimpleCookie
from .build import require, sha
from .catalog import digest, policy

HOST = "https://resonant.lat"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(path, session=None, expected=200, data=None, head=False):
    headers = {"Origin": HOST, "Content-Type": "application/json", "Cache-Control": "no-cache"}
    if session:
        headers.update(session)
        jar = headers.pop("_cookies", [])
        cookies = [value for prefix, value in jar if path.split("?")[0].startswith(prefix)]
        if cookies:
            headers["Cookie"] = "; ".join(cookies)
        if not path.startswith("/api/"):
            for name in ("X-Resonant-Library", "X-Resonant-CSRF", "X-Resonant-User"):
                headers.pop(name, None)
    req = Request(HOST + path, headers=headers, data=json.dumps(data).encode() if data is not None else None,
                  method="HEAD" if head else "POST" if data is not None else "GET")
    try:
        result = build_opener(NoRedirect).open(req, timeout=16)
    except HTTPError as err:
        result = err
    with result:
        require(result.status == expected, "Unexpected HTTP status " + str(result.status))
        return result.read(), result.headers


@contextmanager
def account(credential, owner, selected=None, personal_id=None):
    body, headers = request("/api/session/login", data={"identifier": credential["username"],
                                                       "password": credential["password"]})
    auth = json.loads(body)
    cookies = []
    for raw in headers.get_all("set-cookie", []):
        for key, entry in SimpleCookie(raw).items():
            if entry.value and entry["max-age"] != "0":
                cookies.append((entry["path"] or "/", key + "=" + entry.value))
    session = {"_cookies": cookies, "X-Resonant-User": auth["user"]["id"],
               "X-Resonant-CSRF": auth["csrf"]}
    try:
        require(auth["user"]["id"] == credential["id"] and auth["libraryAccess"] is (owner or bool(selected))
                and (auth["user"]["role"] == "owner") is owner, "Access policy changed")
        grants = {prefix for prefix, entry in cookies if entry.startswith("CloudFront-")}
        if selected:
            libraries = {entry["id"]: entry for entry in auth["libraries"]}
            require(libraries["default"]["releaseId"] == selected["defaultReleaseId"]
                    and libraries["default"]["trackCount"] == 100 and "/" not in grants,
                    "Unexpected default access")
            if owner:
                personal = libraries["personal"]
                require(personal["releaseId"] == personal_id or
                        (personal.get("manifestPath") == "/api/personal" and personal["readyCount"] >= 187),
                        "Wrong personal library")
            else:
                require(personal_id not in {entry["releaseId"] for entry in auth["libraries"]},
                        "Owner catalog disclosed")
            session["X-Resonant-Library"] = "personal" if owner else "default"
        elif not owner:
            require(not grants, "Unexpected media grant")
        yield session
    finally:
        request("/api/session/logout", session, data={})


def verify(state, credentials):
    _, headers = request("/", expected=302)
    require(headers["Location"].split("?")[0] in ("/login/index.html", HOST + "/login/index.html"),
            "Unexpected login redirect")
    require(b"<title>Resonant" in request("/login/index.html")[0], "Unexpected login page")
    for path in ("/api/session", "/api/mixes"):
        request(path, expected=401)
    request("/library/current.json", expected=403)
    media = "/media/" + state["probe"] + ".mp3"
    request(media, expected=403, head=True)
    selected = policy(state)
    if selected:
        root = "/library/catalogs/" + selected["defaultReleaseId"] + "/"
        current = root + "current.json"
        sample = root + "media/" + selected["probe"] + ".mp3"
        request(current, expected=403)
        request(sample, expected=403, head=True)
    edit = None
    with account(credentials["owner"], True, selected, state["release"]) as session:
        request(media, session, head=True)
        if selected:
            legacy = json.loads(request("/library/current.json", session)[0])
            require(legacy["releaseId"] == state["release"] and legacy["trackCount"] == 187,
                    "Private catalog changed")
        files = {"app/releases/" + state["app"] + "/" + k: v for k, v in state["assets"].items()}
        files.update({k: v["sha"] for k, v in state["pointers"].items()})

        def check(key):
            body, headers = request("/" + key, session)
            require(sha(body) == files[key], "Production content mismatch")
            if key.endswith((".js", ".mjs")):
                require("javascript" in headers.get_content_type(), "Invalid JS MIME")
            if key.endswith(".css"):
                require(headers.get_content_type() == "text/css", "Invalid CSS MIME")

        with ThreadPoolExecutor(max_workers=6) as pool:
            list(pool.map(check, files))
        jobs = json.loads(request("/api/mixes", session)[0])["mixes"]
        require(all(not {"prompt", "originalPrompt"}.intersection(j) for j in jobs), "Prompt in listing")
        for job in jobs:
            if job.get("parentId") and job["status"] == "complete":
                edit = "/api/mixes/" + job["id"] + "?view=prompt"
                detail = json.loads(request(edit, session)[0])
                require(isinstance(detail["prompt"], str) and isinstance(detail["original"], bool), "Prompt missing")
        request("/api/session/refresh", session, data={})
    if edit:
        request(edit, expected=401)
    with account(credentials["listener"], False, selected, state["release"]) as session:
        for path in (media, "/library/current.json", "/library/releases/" + state["release"] + "/page-0.json"):
            request(path, session, 403, head=True)
        if selected:
            raw = request(current, session)[0]
            require(sha(raw) == selected["manifestSha256"], "Default manifest mismatch")
            manifest = json.loads(raw)
            require(manifest["releaseId"] == selected["defaultReleaseId"] and manifest["trackCount"] == 100,
                    "Wrong catalog")
            request(sample, session, head=True)
            request("/api/mixes", session)
            request("/api/session/refresh", session, data={})
            personal = None
            if selected.get("uploadResources"):
                auth = json.loads(request("/api/session", session)[0])
                require(auth["user"]["id"] == credentials["listener"]["id"], "Listener session changed")
                personal = next((entry for entry in auth["libraries"] if entry["id"] == "personal"), None)
            session = dict(session, **{"X-Resonant-Library": "personal"})
            if personal is not None:
                # A listener who has imported tracks can read their own Personal catalog.
                require(personal.get("manifestPath") == "/api/personal" and digest(personal["releaseId"])
                        and personal["releaseId"] not in (state["release"], selected["defaultReleaseId"])
                        and 0 <= personal["readyCount"] <= personal["trackCount"] <= 100
                        and personal["trackCount"] > 0, "Invalid listener catalog")
                own = json.loads(request("/api/personal", session)[0])
                require(all(own[k] == personal[k] for k in ("releaseId", "revision", "trackCount")),
                        "Listener manifest mismatch")
                request("/api/personal/media/" + state["probe"], session, 403)
                request("/api/profile", session)
                private = json.loads(request("/api/mixes", session)[0])["mixes"]
                require({m["id"] for m in private}.isdisjoint(m["id"] for m in jobs), "Owner mix disclosed")
                if edit:
                    request(edit, session, 404)
                return
        for path in ("/api/mixes", "/api/profile", edit):
            if path:
                request(path, session, 403)
        if not selected:
            request("/api/session/refresh", session, 403, data={})

"""Exercise the actual site without downloading audio or starting a job."""
import json
from contextlib import contextmanager
from concurrent.futures import ThreadPoolExecutor
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, Request, build_opener
from .build import require, sha

HOST = "https://resonant.lat"


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def request(path, session=None, expected=200, data=None, head=False):
    headers = {"Origin": HOST, "Content-Type": "application/json", "Cache-Control": "no-cache"}
    if session:
        headers.update(session)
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
def account(credential, owner):
    body, headers = request("/api/session/login", data={"identifier": credential["username"],
                                                       "password": credential["password"]})
    auth = json.loads(body)
    cookies = [v.split(";")[0] for v in headers.get_all("set-cookie", []) if v.split(";")[0].split("=", 1)[1]]
    session = {"Cookie": "; ".join(cookies), "X-Resonant-User": auth["user"]["id"],
               "X-Resonant-CSRF": auth["csrf"]}
    try:
        require(auth["user"]["id"] == credential["id"] and auth["libraryAccess"] is owner
                and (auth["user"]["role"] == "owner") is owner, "Access policy changed")
        if not owner:
            require(not any(v.startswith("CloudFront-") for v in cookies), "Unexpected media grant")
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
    edit = None
    with account(credentials["owner"], True) as session:
        request(media, session, head=True)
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
    with account(credentials["listener"], False) as session:
        for path in (media, "/library/current.json", "/library/releases/" + state["release"] + "/page-0.json"):
            request(path, session, 403, head=True)
        for path in ("/api/mixes", "/api/profile", edit):
            if path:
                request(path, session, 403)
        request("/api/session/refresh", session, 403, data={})

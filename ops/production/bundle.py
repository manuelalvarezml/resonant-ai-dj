"""The only inputs sent by GitHub. No catalog, media, account or build state."""
import io
import subprocess
import sys
import zipfile
from pathlib import Path, PurePosixPath

WEB = "packages/web-player/"
SERVER = "deploy/serverless/"
API = SERVER + "api/"
MODULES = API + "node_modules/"
PYTHON = {
    SERVER + "runtime/": ("worker", "runtime/"),
    "packages/prompt-to-playlist/src/": ("worker", "packages/prompt-to-playlist/src/"),
    "src/dj_collection_set_builder/": ("mix", "src/dj_collection_set_builder/"),
    SERVER + "mix/": ("mix", ""),
}


def route(name):
    if name.startswith(WEB + "src/") and name.endswith((".js", ".css", ".mjs", ".svg")):
        return "web", name[len(WEB):]
    if name.startswith(WEB + "public/"):
        key = name[len(WEB + "public/"):]
        if key not in ("config.json", "prepare-web.html", "app-status.json", "app-status.md") and key.endswith(
                (".html", ".js", ".css", ".woff", ".woff2", ".ttf", ".txt", ".ico", ".svg", ".png", ".webp")):
            return "web", key
    if name.startswith(SERVER + "login/") and name.endswith((".js", ".html", ".css", ".svg", ".png")):
        return "login", name[len(SERVER):]
    if name.startswith(API):
        key = name[len(API):]
        if "/" not in key and key not in ("manage-accounts.mjs", "cloud-fixtures.mjs") and key.endswith((".js", ".mjs", "package.json", "package-lock.json")):
            return "api", key
    for prefix, (service, folder) in PYTHON.items():
        if name.startswith(prefix) and name.endswith(".py") and name != SERVER + "mix/export_sections.py":
            return service, folder + name[len(prefix):]
    if name.startswith(SERVER) and (name.endswith(".lock") or "Dockerfile" in name):
        return "runtime-base", name
    return None


def bundle(dest, dependencies=True):
    names = subprocess.check_output(["git", "ls-files", "-z"]).decode().split("\0")
    with zipfile.ZipFile(dest, "w", zipfile.ZIP_DEFLATED) as z:
        for name in sorted(n for n in names if n and route(n)):
            p = Path(name)
            if p.is_symlink() or not p.is_file():
                raise ValueError("Unexpected runtime input")
            z.write(p, name)
        if dependencies:
            for path in sorted(Path(MODULES).rglob("*")):
                if path.is_file() and ".bin" not in path.parts:
                    if path.is_symlink() or path.suffix == ".node":
                        raise ValueError("Expected plain JS dependencies")
                    z.write(path, path.as_posix())


def unpack(raw):
    with zipfile.ZipFile(io.BytesIO(raw)) as z:
        if len(z.infolist()) > 30000 or sum(i.file_size for i in z.infolist()) > 100 << 20:
            raise ValueError("Source exceeds release bounds")
        files = {}
        for name in z.namelist():
            path = PurePosixPath(name)
            if (path.is_absolute() or ".." in path.parts or path.as_posix() != name or name in files
                    or not (route(name) or name.startswith(MODULES))):
                raise ValueError("Unexpected input")
            files[name] = z.read(name)
        if not {WEB + "src/app.js", WEB + "public/index.html", API + "aws.mjs", SERVER + "mix/worker.py",
                SERVER + "runtime/worker.py", SERVER + "login/index.html"} <= files.keys():
            raise ValueError("Incomplete source archive")
        return files


if __name__ == "__main__":
    bundle(sys.argv[1])

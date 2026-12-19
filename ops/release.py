"""Manual Mac entry point. The release-specific publisher must verify live versions."""
import argparse
import json
import shutil
import subprocess
from pathlib import Path

from monitor import healthy, notify

ROOT = Path(__file__).resolve().parents[1]
REPO = "manuelalvarezml/resonant-ai-dj"


def read(*args):
    return subprocess.check_output(args, cwd=ROOT, text=True).strip()


def preflight():
    sha = read("git", "rev-parse", "HEAD")
    if read("git", "status", "--porcelain"):
        raise RuntimeError("Use a clean checkout")
    if read("gh", "api", f"repos/{REPO}/commits/main", "--jq", ".sha") != sha:
        raise RuntimeError("Checkout must match merged main")
    runs = json.loads(read("gh", "api", f"repos/{REPO}/actions/workflows/checks.yml/runs?event=push&head_sha={sha}"))
    if not runs["workflow_runs"] or runs["workflow_runs"][0]["conclusion"] != "success":
        raise RuntimeError("Missing successful main checks")
    return sha


def release(command):
    sha = read("git", "rev-parse", "--short", "HEAD")
    url = read("security", "find-generic-password", "-a", "resonant", "-s", "resonant-slack", "-w")
    stage = "preflight"
    try:
        preflight()
        receipt = ROOT / "output/serverless-cloud/active-deployment.json"
        old = json.loads(receipt.read_bytes())
        backup = receipt.with_name(f"before-{sha}.json")
        if not backup.exists():
            shutil.copy2(receipt, backup)
        stage = "publish and verify version"
        subprocess.run(command, cwd=ROOT, check=True)
        current = json.loads(receipt.read_bytes())
        if current == old or not current.get("releaseId"):
            raise RuntimeError("Missing updated release receipt")
        stage = "site and API"
        if not healthy():
            raise RuntimeError("Public smoke failed")
    except BaseException:
        notify(url, f"🔴 Resonant · {sha} · failed at {stage}")
        raise
    notify(url, f"🟢 Resonant · {sha} · production deployed · https://resonant.lat")


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("command", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    if args.command:
        release(args.command)
    else:
        print("Preflight only:", preflight())

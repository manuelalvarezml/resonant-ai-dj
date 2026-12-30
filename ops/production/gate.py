"""Only a merged PR at a green, current main tip is eligible for production."""
import json
import os
import subprocess
import time


def api(path):
    raw = subprocess.check_output(["gh", "api", "--paginate", "--slurp",
                                   "repos/" + os.environ["GITHUB_REPOSITORY"] + "/" + path])
    return json.loads(raw)


def passed(ref):
    checks = [c for page in api(f"commits/{ref}/check-runs?filter=latest&per_page=100")
              for c in page["check_runs"] if not publisher(c)]
    statuses = [s for page in api(f"commits/{ref}/status?per_page=100") for s in page["statuses"]]
    if any(c["conclusion"] not in (None, "success", "neutral", "skipped") for c in checks) or any(
            s["state"] in ("failure", "error") for s in statuses):
        raise SystemExit("A check failed")
    return (any(c["name"] == "Resonant tests" and c["conclusion"] == "success" for c in checks)
            and all(c["status"] == "completed" for c in checks) and all(s["state"] == "success" for s in statuses))


def publisher(check):
    # A retry must not deadlock on itself or the previous publisher.
    return (check.get("app", {}).get("slug") == "github-actions" and
            check["name"].split(" / ")[-1] == "Publish verified main") or (
                "/actions/runs/" + os.environ["GITHUB_RUN_ID"] + "/" in (check["details_url"] or ""))


def ready(sha):
    if api("commits/main")[0]["sha"] != sha:
        print("Superseded by newer main. Skipping.")
        return False
    merges = [pr for page in api(f"commits/{sha}/pulls") for pr in page
              if pr["merged_at"] and pr["base"]["ref"] == "main" and pr["merge_commit_sha"] == sha]
    if not merges:
        print("No merged pull request for this commit. Skipping.")
        return False
    runs = api(f"actions/workflows/checks.yml/runs?branch=main&event=push&head_sha={sha}")[0]["workflow_runs"]
    if not runs or runs[0]["conclusion"] != "success" or runs[0]["head_sha"] != sha:
        raise SystemExit("Missing successful main checks")
    for _ in range(60):
        if passed(sha) and passed(merges[0]["head"]["sha"]):
            print("Verified merged PR", merges[0]["number"], sha)
            return True
        time.sleep(10)
    raise SystemExit("Timed out waiting for checks")


if __name__ == "__main__":
    target = os.environ["GITHUB_SHA"]
    if subprocess.check_output(["git", "rev-parse", "HEAD"], text=True).strip() != target:
        raise SystemExit("Unexpected checkout")
    result = ready(target)
    with open(os.environ["GITHUB_OUTPUT"], "a") as out:
        print("ready=" + str(result).lower(), file=out)

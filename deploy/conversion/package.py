"""Make an allowlisted, reproducible worker ZIP without contacting AWS."""
import base64
import hashlib
from pathlib import Path
import sys
import zipfile


def build(dest):
    worker = Path(__file__).with_name("worker.py").read_bytes()
    info = zipfile.ZipInfo("worker.py", date_time=(2026, 1, 1, 0, 0, 0))
    info.external_attr = 0o100644 << 16
    with zipfile.ZipFile(dest, "x") as archive:
        archive.writestr(info, worker)
    return base64.b64encode(hashlib.sha256(dest.read_bytes()).digest()).decode()


if __name__ == "__main__":
    print(build(Path(sys.argv[1])))

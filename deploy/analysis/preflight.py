"""Verify the CPU image and mounted model archive before requesting a lease."""
from pathlib import Path
import subprocess
import sys

from .artifacts import PINS, encode, require, sha
from .sections import digest


# SHA-256 of sorted relative asset path -> [byte size, SHA-256] from the
# validated Linux inputs. Covers only public model assets and the frozen text
# bank. No music, personal identifiers, storage locations or credentials.
MODEL_DIGEST = "fcb0fd023b4ce8d098a7b42ebf2c5de0549391bdc0cba90addd734236c38274a"
MODEL_DIRS = {"estimator-models", "maest-models", "semantic-models", "semantic-text-cache",
              "supervised-models", "top-estimators"}
LOCKS = {
    "requirements-aws.lock": "caf90fece9e958e12d6aa96dd1c9609dbea8dbb7a4a8554355f21c883355237a",
    "requirements-build.lock": "9aadad690222e1dedace620d5c2f1a2c35373b7793c660484f69ce0e00d4e2bc",
    "requirements-cpu.lock": "9f71a3de682905aea9d9353c559d37a66794248f808433cc1d15d51e1635792e",
    "playlist.lock": "016b2c8cff743c3c22c057f3bb99cdd0a43123392b9ea5836bd88eaa50b5607f",
    "sections.lock": "4b82a5784482be53066e92ba3197af68265088ced8fbeabde4333ac1ad040f8a",
}


def verify_mount(models):
    output = models / "output"
    require({p.name for p in output.iterdir()} == MODEL_DIRS)
    inventory = {}
    for path in sorted(output.rglob("*")):
        if not path.is_dir():
            require(path.is_file() and path.resolve().is_relative_to(models.resolve()))
            inventory[path.relative_to(models).as_posix()] = [path.stat().st_size, digest(path)]
    require(len(inventory) == 205 and sha(encode(inventory)) == MODEL_DIGEST)
    structure = PINS["allin1"]
    cache = models / "huggingface/hub"
    for fold in structure["weight_files"]:
        paths = list(cache.glob("models--*/snapshots/" + structure["weights_revision"] + "/" + fold["name"]))
        require(len(paths) == 1 and paths[0].resolve().is_relative_to(cache.resolve())
                and digest(paths[0]) == fold["sha256"])
    demix = models / "torch/hub/checkpoints/955717e8-8726e21a.th"
    require(demix.is_file() and demix.resolve().is_relative_to(models.resolve())
            and digest(demix) == "8726e21a993978c7ba086d3872e7608d7d5bfca646ca4aca459ffda844faa8b4")


def verify_image(root=Path("/opt/resonant")):
    require(sys.platform == "linux" and sys.version_info[:3] == (3, 12, 10))
    require(all(digest(root / name) == expected for name, expected in LOCKS.items()))
    for tool, stage in (("ffprobe", "metadata"), ("ffmpeg", "loudness")):
        version = subprocess.check_output([tool, "-version"], text=True).splitlines()[0]
        require(version == PINS[stage]["version"])
    from prompt_to_playlist import specialists, supervised
    require(all(specialists.identity(s) == PINS[s]["model_id"] for s in specialists.STAGES))
    require(supervised.identity() == PINS["emotion_music2emo"]["model_id"])
    verify_mount(root / "models")

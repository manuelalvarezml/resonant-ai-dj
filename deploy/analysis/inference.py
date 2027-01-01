"""Bounded Linux subprocesses. The controller never imports an audio model."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import signal
import subprocess
import sys
import tempfile
import time

from .artifacts import STAGE_TIMEOUT, encode, require
from .sections import digest
from .preflight import MODEL_DIRS


def duration_error(stage, result):
    error = str(result.error)
    return (stage == "key_sheetsage2" and result.status == "failed"
            and "KeyEstimates" in error and "Invalid key intervals" in error)


def lossless_wav(source, target, reported):
    """Reproduce the verified MP3 duration repair. Never resample, trim or pad."""
    import numpy as np
    import soundfile as sf
    frames, pcm = 0, hashlib.sha256()
    with sf.SoundFile(source) as audio:
        channels, rate = audio.channels, audio.samplerate
        require(1 <= channels <= 2 and 8000 <= rate <= 48000)
        with sf.SoundFile(target, "x", samplerate=rate, channels=channels,
                          subtype="FLOAT", format="WAV") as out:
            for block in audio.blocks(blocksize=65536, dtype="float32", always_2d=True):
                frames += len(block)
                require(frames * channels * 4 <= 2 * 1024**3 and np.isfinite(block).all())
                pcm.update(block.tobytes())
                out.write(block)
    duration = frames / rate
    require(.001 < duration - reported < 1)
    check = hashlib.sha256()
    with sf.SoundFile(target) as wav:
        require((wav.samplerate, wav.channels, len(wav)) == (rate, channels, frames))
        for block in wav.blocks(blocksize=65536, dtype="float32", always_2d=True):
            check.update(block.tobytes())
    require(pcm.digest() == check.digest())
    return dict(reason="FFprobe MP3 length versus decoder duration", policy="soundfile-lossless-f32-v1",
                mp3_sha256=digest(source), mp3_reported_seconds=reported, wave_sha256=digest(target),
                pcm_sha256=pcm.hexdigest(), decoder=sf.__libsndfile_version__, frames=frames,
                rate=rate, decoded_duration_s=duration, identical_samples=True)


def playlist_stage(folder, stage):
    from prompt_to_playlist import web_bridge
    from prompt_to_playlist.analysis_pipeline import analyze_folder

    def run(source, out):
        root = web_bridge.ROOT / "output"
        result, _ = analyze_folder(
            folder=source.parent, source_name=source.name, output_dir=out, resume=True, max_tracks=1,
            algorithms=[stage], model_dir=root / ("maest-models" if stage == "genre_maest" else "estimator-models"),
            max_worker_rss_mb=11264, min_available_ram_mb=3072, cpu_threads=4,
            worker_timeout_s=STAGE_TIMEOUT, progress=lambda _: None)
        require(result.source_hashes_unchanged and result.source_inventory_unchanged)
        return result

    source = folder / "audio/input.mp3"
    source_hash = digest(source)
    out = folder / "checkpoint"
    result = run(source, out)
    decoder = None
    if duration_error(stage, result.tracks[0].algorithms[0]):
        from prompt_to_playlist.supervised import duration_of
        # A single conditional retry under the original outer stage deadline.
        # The failed attempt has no checkpoint. Keep provenance on the MP3.
        wav = folder / "decoded/input.wav"
        wav.parent.mkdir()
        decoder = lossless_wav(source, wav, duration_of(source))
        out = folder / "recovery"
        result = run(wav, out)
        require(digest(wav) == decoder["wave_sha256"] and digest(source) == source_hash)
    if result.tracks[0].algorithms[0].status == "failed":
        raise RuntimeError("Analysis stage failed")
    input_hash = decoder["wave_sha256"] if decoder else source_hash
    raw = (out / ".checkpoints" / f"{input_hash}.{stage}.json").read_bytes()
    row = json.loads(raw)
    require(web_bridge.compatible(row["result"]))
    if decoder:
        row["decoder_evidence"] = decoder
    assets = [{k: getattr(a, k) for k in ("asset_id", "filename", "sha256", "size_bytes")}
              for a in result.model_assets]
    config = dict(pipeline=result.pipeline_version, threads=result.cpu_threads_per_worker,
                  versions=result.tool_versions, assets=assets)
    row.update(config=config, source_sha256=source_hash, descriptors=result.tracks[0].descriptor_document)
    (folder / "result.json").write_bytes(encode(row))


def stage_environment(root, folder):
    # Transformers writes the module cache even when all model weights are local.
    # Keep generated files inside this stage's disposable, private workspace.
    return dict(PATH=os.environ["PATH"], OMP_NUM_THREADS="4", OPENBLAS_NUM_THREADS="1",
                MKL_NUM_THREADS="4", TOKENIZERS_PARALLELISM="false", HF_HUB_OFFLINE="1",
                TRANSFORMERS_OFFLINE="1", PYTHONDONTWRITEBYTECODE="1",
                TORCH_HOME=str(root / "models/torch"), HF_HOME=str(root / "models/huggingface"),
                HF_MODULES_CACHE=str(folder / "hf_modules"), HOME=str(folder), TMPDIR=str(folder))


def section_command(python, work):
    # Keep this package's queue.py off the import path when dependencies import
    # the standard library queue module. The section environment is self-contained.
    return [str(python), "-I", str(Path(__file__).with_name("sections.py")), str(work)]


def infer(t, track, fetch, root=Path("/opt/resonant")):
    if sys.platform != "linux" or not (root / "sections/bin/python").is_file():
        raise RuntimeError("Provisioned Linux image required")
    import psutil
    if shutil.disk_usage("/tmp").free < 5 * 1024**3 or psutil.virtual_memory().available < 3 * 1024**3:
        raise RuntimeError("Insufficient worker resources")
    with tempfile.TemporaryDirectory(prefix="analysis-") as name:
        folder = Path(name)
        (folder / "audio").mkdir()
        source = folder / "audio/input.mp3"
        fetch(source)
        require(source.stat().st_size == track["bytes"] and digest(source) == t["sha256"])
        source.chmod(0o400)
        env = stage_environment(root, folder)
        if t["stage"] == "allin1":
            (folder / "track.json").write_bytes(encode(dict(sha256=t["sha256"],
                                                           duration_s=track["durationMs"] / 1000)))
            command = section_command(root / "sections/bin/python", name)
        else:
            # Absolute source roots in the existing model adapters must never
            # share an audio-vector cache between users or concurrent tasks.
            shutil.copytree(root / "src", folder / "src")
            (folder / "output").mkdir()
            for model in (root / "models/output").iterdir():
                require(model.is_dir() and model.name in MODEL_DIRS)
                (folder / "output" / model.name).symlink_to(model, target_is_directory=True)
            env["PYTHONPATH"] = f"{folder}/src:{root}"
            command = [sys.executable, "-m", "deploy.analysis.inference", name, t["stage"]]
        started = int(time.time())
        clock = time.monotonic()
        peak = 0
        with subprocess.Popen(command, cwd=name, env=env, stdin=subprocess.DEVNULL,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                              start_new_session=True) as child:
            try:
                while child.poll() is None:
                    try:
                        parent = psutil.Process(child.pid)
                        rss = sum(p.memory_info().rss for p in [parent, *parent.children(recursive=True)])
                        peak = max(peak, rss)
                    except psutil.NoSuchProcess:
                        pass
                    if time.monotonic() - clock >= STAGE_TIMEOUT or peak > 12 * 1024**3:
                        raise TimeoutError("Stage resource limit")
                    time.sleep(.2)
            finally:
                if child.poll() is None:
                    os.killpg(child.pid, signal.SIGKILL)
                    child.wait()
            if child.returncode:
                raise RuntimeError("Estimator process failed")
        require(digest(source) == t["sha256"])
        return dict(evidence=json.loads((folder / "result.json").read_bytes()), startedAt=started,
                    finishedAt=int(time.time()), metrics=dict(wallMs=round((time.monotonic() - clock) * 1000),
                                                            peakRssBytes=peak))


if __name__ == "__main__":
    if sys.platform != "linux":
        raise SystemExit("Linux required")
    playlist_stage(Path(sys.argv[1]), sys.argv[2])

"""Continuous AAC-LC encode with atomic fMP4 HLS publication and copy-only download."""

from __future__ import annotations
import json, math, re, subprocess, time
from pathlib import Path
from .section_graph import compile_graph
from .section_mix import RATE, VERSION
from .ingest import sha256_file, require_ffmpeg
from .render import RenderError, probe_duration_s

BUILD = VERSION
BITRATE = "256k"


def parse_loudness(log: str) -> dict:
    summary = log.rsplit("Summary:", 1)[-1]
    result = {}
    for key, pattern in [
        ("integrated", r"I:\s+([-+\w.]+) LUFS"),
        ("range", r"LRA:\s+([-+\w.]+) LU"),
        ("true_peak", r"Peak:\s+([-+\w.]+) dBFS"),
    ]:
        match = re.search(pattern, summary)
        if not match:
            raise RenderError("Loudness scanner did not produce a complete summary")
        value = float(match[1])
        result[key] = value if math.isfinite(value) else None
    return result


def render_hls(
    source,
    compiled,
    directory: Path,
    *,
    progress=lambda x: None,
    cancelled=lambda: False,
    deadline_s=780,
):
    directory = directory.resolve()
    started = time.monotonic()
    process = None

    def check():
        if cancelled():
            raise RenderError("Mix cancelled.")
        if time.monotonic() - started > deadline_s:
            raise RenderError("Mix exceeded its render deadline.")

    try:
        plan = compiled["plan"]
        directory.mkdir(parents=True, exist_ok=False)
        if len(plan["segments"]) > 10 or compiled["duration_s"] > 3600:
            raise RenderError("Mix limit is 10 tracks / 60 minutes.")
        version, _ = require_ffmpeg()
        inputs, graph = compile_graph(source, plan)
        # Ten tracks with tempo glides and independent sweep commands can
        # exceed Linux's per-argument limit. Keep the script local to the
        # render directory and out of the explicit publication list.
        graph_args = ["-filter_complex", graph]
        if len(graph) > 100_000:
            script = directory / "mix.ffgraph"
            script.write_text(graph)
            option = "-/filter_complex" if int(version.split(".")[0]) >= 7 else "-filter_complex_script"
            graph_args = [option, str(script)]
        command = [
            "ffmpeg",
            "-y",
            "-hide_banner",
            "-nostdin",
            "-nostats",
            "-filter_complex_threads",
            "1",
            *(
                ["-filter_buffered_frames", "4096"]
                if int(version.split(".")[0]) >= 8
                else []
            ),
            *inputs,
            *graph_args,
            "-map",
            "[delivery]",
            "-map_metadata",
            "-1",
            "-c:a",
            "aac",
            "-profile:a",
            "aac_low",
            "-b:a",
            BITRATE,
            "-ar",
            str(RATE),
            "-ac",
            "2",
            "-f",
            "hls",
            "-hls_time",
            "2",
            "-hls_segment_type",
            "fmp4",
            "-hls_playlist_type",
            "event",
            "-hls_flags",
            "temp_file",
            "-hls_fmp4_init_filename",
            "init.mp4",
            "-hls_segment_filename",
            str(directory / "segment-%05d.m4s"),
            str(directory / "encoded.m3u8"),
        ]
        published = set()
        first = None

        def publish():
            nonlocal first
            p = directory / "encoded.m3u8"
            if not p.exists():
                return
            text = p.read_text()
            names = [x for x in text.splitlines() if x and not x.startswith("#")]
            if not names:
                return
            # ffmpeg temp_file atomically renames each closed segment before manifest.
            needed = ["init.mp4", *names]
            if any(not (directory / n).is_file() for n in needed):
                raise RenderError("Incomplete segment publication.")
            new = [n for n in needed if n not in published]
            if not new:
                return
            preview = text.replace("#EXT-X-ENDLIST\n", "").replace(
                "#EXTM3U\n", "#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n"
            )
            if first is None:
                first = time.monotonic() - started
            progress(
                {
                    "event": "segments",
                    "files": new,
                    "manifest": preview,
                    "available_s": sum(
                        float(x.split(":")[1].rstrip(","))
                        for x in text.splitlines()
                        if x.startswith("#EXTINF:")
                    ),
                }
            )
            published.update(new)

        with (directory / "ffmpeg.log").open("w") as log:
            process = subprocess.Popen(command, stderr=log, stdout=subprocess.DEVNULL)
            while process.poll() is None:
                check()
                publish()
                time.sleep(0.05)
        if process.returncode:
            raise RenderError((directory / "ffmpeg.log").read_text()[-1800:])
        check()
        publish()
        progress({"event": "verifying"})
        # Copy the original AAC packets into a fast-start M4A. No second encoder.
        process = subprocess.Popen(
            [
                "ffmpeg",
                "-y",
                "-hide_banner",
                "-loglevel",
                "error",
                "-i",
                str(directory / "encoded.m3u8"),
                "-map",
                "0:a:0",
                "-c:a",
                "copy",
                "-movflags",
                "+faststart",
                str(directory / "mix.m4a"),
            ],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        while process.poll() is None:
            check()
            time.sleep(0.05)
        if process.returncode:
            raise RenderError("Download muxing failed.")
        check()
        with (directory / "aac-check.log").open("w") as log:
            process = subprocess.Popen(
                [
                    "ffmpeg",
                    "-hide_banner",
                    "-nostats",
                    "-i",
                    str(directory / "mix.m4a"),
                    "-af",
                    "ebur128=peak=true:framelog=verbose",
                    "-f",
                    "null",
                    "-",
                ],
                stdout=subprocess.DEVNULL,
                stderr=log,
            )
            while process.poll() is None:
                check()
                time.sleep(0.05)
        if process.returncode:
            raise RenderError("Encoded audio verification failed.")
        measurements = {
            "master": parse_loudness((directory / "ffmpeg.log").read_text()),
            "aac": parse_loudness((directory / "aac-check.log").read_text()),
        }
        check()
        duration = probe_duration_s(directory / "mix.m4a")
        if abs(duration - compiled["duration_s"]) > 0.08:
            raise RenderError("Encoded timeline differs from the validated plan.")
        if any(
            m["true_peak"] is None or m["true_peak"] > -1 for m in measurements.values()
        ):
            raise RenderError("True peak did not pass the -1 dBTP completion gate.")
        if any(
            sha256_file(source / (s["track_id"] + ".mp3")) != s["track_id"]
            for s in plan["segments"]
        ):
            raise RenderError("A source changed during rendering.")
        files = [
            "init.mp4",
            *sorted(p.name for p in directory.glob("segment-*.m4s")),
            "mix.m4a",
        ]
        result = {
            "schema": "resonant/hls-mix/1",
            "status": "complete",
            "build": BUILD,
            "ffmpeg": version,
            "bitrate": BITRATE,
            "duration_s": duration,
            "planned_duration_s": compiled["duration_s"],
            "first_segment_s": first,
            "wall_s": time.monotonic() - started,
            "measurements": measurements,
            "hashes": {n: sha256_file(directory / n) for n in files},
            "warnings": compiled["warnings"],
        }
        (directory / "verification.json").write_text(
            json.dumps(result, indent=2) + "\n"
        )
        progress(
            {
                "event": "complete",
                "files": ["mix.m4a", "verification.json"],
                "manifest": (directory / "encoded.m3u8")
                .read_text()
                .replace(
                    "#EXTM3U\n", "#EXTM3U\n#EXT-X-START:TIME-OFFSET=0,PRECISE=YES\n"
                ),
                "result": result,
            }
        )
        return result
    finally:
        if process and process.poll() is None:
            process.terminate()
            try:
                process.wait(timeout=3)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait()

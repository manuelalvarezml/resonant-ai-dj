#!/usr/bin/env python3
"""Generate display-only envelopes from the verified local render sources.

Run with the DJ environment and PYTHONPATH=src. Only the binary summaries
belong under the protected /library/peaks/v1/ distribution prefix.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import struct
import subprocess
from concurrent.futures import ThreadPoolExecutor

import numpy as np

RATE = 44100
HOP = 100
CHANNELS = 2
HEADER = struct.Struct("<4s32sIi")


def summarize(pcm):
    """Signed extrema across both channels and RMS, retaining partial tails."""
    windows = len(pcm) // HOP
    blocks = pcm[:windows * HOP].reshape(windows, HOP * CHANNELS)
    values = np.column_stack((blocks.max(axis=1), -blocks.min(axis=1),
                              np.sqrt(np.mean(blocks * blocks, axis=1))))
    if len(pcm) % HOP:
        tail = pcm[windows * HOP:]
        values = np.vstack((values, [tail.max(), -tail.min(), np.sqrt(np.mean(tail * tail))]))
    if not np.isfinite(values).all():
        raise ValueError("Invalid PCM in peak export")
    # One amplitude unit is 200 steps. Leave headroom for MP3 overshoots.
    return np.rint(np.clip(values * 200, 0, 255)).astype('u1').tobytes()


def export(row, media, output):
    from dj_collection_set_builder.render_timing import render_coordinates

    key = row["sha256"]
    if not re.fullmatch("[0-9a-f]{64}", key) or row["id"] != key:
        raise ValueError("Unexpected source identity")
    source = media / (key + ".mp3")
    with source.open("rb") as handle:
        if hashlib.file_digest(handle, "sha256").hexdigest() != key:
            raise ValueError("Media checksum mismatch")
    # Move measured grid ticks onto the FFmpeg clock only where the renderer
    # has a pinned source + evidence + decoder calibration. PCM stays intact.
    corrected = render_coordinates(row)
    offset = 0 if corrected is row else round((corrected["beats_s"][0] - row["beats_s"][0]) * RATE)
    command = ["ffmpeg", "-nostdin", "-v", "error", "-threads", "1", "-i", str(source),
               "-map", "0:a:0", "-ar", str(RATE), "-ac", str(CHANNELS), "-f", "f32le", "pipe:1"]
    count = 0
    data = bytearray()
    with subprocess.Popen(command, stdout=subprocess.PIPE) as proc:
        try:
            while chunk := proc.stdout.read(RATE * 8 * CHANNELS * 4):
                pcm = np.frombuffer(chunk, dtype="<f4").reshape(-1, CHANNELS)
                data.extend(summarize(pcm))
                count += len(pcm)
        finally:
            proc.stdout.close()
        if proc.wait() or not count or abs(count / RATE - row["duration_s"]) > 1:
            raise ValueError("Incomplete FFmpeg decode")
    if len(data) != 3 * ((count + HOP - 1) // HOP):
        raise ValueError("Incomplete waveform")
    payload = HEADER.pack(b"RPK1", bytes.fromhex(key), count, offset) + data
    tmp = output / (key + ".tmp")
    tmp.write_bytes(payload)
    tmp.replace(output / (key + ".bin"))
    return len(payload)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("evidence", type=Path)
    parser.add_argument("media", type=Path)
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    os.umask(0o077)
    tracks = json.loads(args.evidence.read_bytes())["tracks"]
    if not tracks or len({t["id"] for t in tracks}) != len(tracks):
        raise ValueError("Invalid render catalog")
    args.output.mkdir(exist_ok=True, parents=True)
    total = 0
    with ThreadPoolExecutor(max_workers=2) as pool:
        sizes = pool.map(lambda row: export(row, args.media, args.output), tracks)
        for index, size in enumerate(sizes, 1):
            total += size
            if index % 20 == 0 or index == len(tracks):
                print(f"{index}/{len(tracks)} verified waveforms, {total} bytes", flush=True)


if __name__ == "__main__":
    main()

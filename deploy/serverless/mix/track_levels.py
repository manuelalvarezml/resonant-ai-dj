"""Optional full-source EBU R128 meters for verified MP3s."""

import base64
import math
import re
import subprocess
import time

# The log clock is the last sample in each completed 100 ms interval.
_FRAME = re.compile(
    rb"^\[Parsed_ebur128_\d+ @ [^\]]+\]\s+t:\s*([\d.]+)\s+TARGET:.*?"
    rb"\sM:\s*(-?[\d.]+|-inf|-?nan)\s+S:\s*(-?[\d.]+|-inf|-?nan)\s", re.MULTILINE
)
MAX_SECONDS = 3600


def _code(value):
    # Half-LU steps. Zero is below the display floor, including digital silence.
    # FFmpeg can report NaN as a rolling sum decays into digital silence.
    # Retain its position as unavailable rather than shifting the entire curve.
    if math.isnan(value):
        return 255
    return min(254, max(1, round(2 * value) + 200)) if value >= -99.5 else 0


def parse_levels(log, duration):
    frames = bytearray()
    for i, match in enumerate(_FRAME.finditer(log), 1):
        end, momentary, short = map(float, match.groups())
        if abs(end - i / 10) > 0.005 or i > MAX_SECONDS * 10:
            raise ValueError("Discontinuous loudness readings")
        frames.extend((_code(momentary) if i >= 4 else 0, _code(short) if i >= 30 else 0))
    # Allow for MP3 container padding and the last partial interval.
    if not frames or abs(len(frames) / 20 - duration) > 1 or b"Summary:" not in log:
        raise ValueError("Incomplete loudness scan")
    return base64.b64encode(frames).decode("ascii")


def measure(path, duration, timeout):
    if not math.isfinite(duration) or not 0 < duration <= MAX_SECONDS:
        raise ValueError("Invalid source duration")
    result = subprocess.run(
        ["ffmpeg", "-nostdin", "-hide_banner", "-nostats", "-xerror", "-threads", "1",
         "-filter_threads", "1", "-protocol_whitelist", "file", "-f", "mp3", "-i", str(path),
         "-map", "0:a:0", "-t", str(MAX_SECONDS + 1),
         "-af", "aresample=48000,asetpts=N/SR/TB,ebur128=framelog=info", "-f", "null", "-"],
        stderr=subprocess.PIPE, stdout=subprocess.DEVNULL, timeout=timeout, check=True,
    )
    return parse_levels(result.stderr, duration)


def _decode(data, duration):
    frames = base64.b64decode(data, validate=True)
    if (not frames or len(frames) % 2 or not 0 < duration <= MAX_SECONDS
            or abs(len(frames) / 20 - duration) > 1):
        raise ValueError("Invalid loudness curve")
    return frames


def prepare(client, table, job, row, path, until):
    """Return frame pairs for a verified source. Only scans share the deadline."""
    try:
        library = job.get("libraryId", "personal")
        pk = f"LEVELS#1#{job['owner']}#{library}#{row['sha256']}"
        key = {"pk": {"S": pk}, "sk": {"S": "META"}}
        item = client.get_item(
            TableName=table, Key=key, ProjectionExpression="pk, #f",
            ExpressionAttributeNames={"#f": "frames"}, ConsistentRead=True
        ).get("Item")
        if item:
            return _decode(item["frames"]["S"], row["duration_s"])
        remaining = until - time.monotonic()
        if remaining <= 0:
            return
        data = measure(path, row["duration_s"], remaining)
        frames = _decode(data, row["duration_s"])
        try:
            client.put_item(TableName=table, Item={**key, "frames": {"S": data}},
                            ConditionExpression="attribute_not_exists(pk)")
        except Exception as error:
            print("Optional loudness cache write failed:", type(error).__name__, flush=True)
        return frames
    except Exception as error:
        # An unavailable meter must never take down a mix or log source metadata.
        print("Optional source loudness unavailable:", type(error).__name__, flush=True)

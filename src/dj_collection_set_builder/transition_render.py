"""Edit a single join. No whole-plan rendering or whole-file audio filters."""

from __future__ import annotations

from hashlib import sha256
import mmap
from pathlib import Path
from struct import pack
import subprocess
import time

from .section_graph import compile_graph
from .section_hls import BITRATE, parse_loudness
from .transition_plan import FRAME, RATE
from .ingest import require_ffmpeg, sha256_file
from .render import RenderError

# Four packets of matching parent PCM on both sides of the cut, then an
# eight-packet crossfade inside the planner's sixteen-packet solo handles.
CONTEXT = 4
FADE = 8


def packet_table(path, clock=None):
    """Only index samples. FFprobe does not decode the program."""
    result = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "packet=pts,duration,size,pos",
            "-of",
            "csv=p=0",
            str(path),
        ],
        capture_output=True,
        timeout=40,
        check=True,
    )
    packets = []
    for line in result.stdout.splitlines():
        pts, duration, size, pos = map(int, line.split(b",")[:4])
        # Early HLS exports carry ~5 ms of limiter timestamp jitter.
        # One AAC-LC access unit still decodes to exactly 1024 samples.
        if clock is not None:
            clock.append(pts)
        if (
            abs(pts - len(packets) * FRAME) >= FRAME
            or not 0 < duration < 2 * FRAME
            or not 0 < size <= 8192
            or pos < 0
        ):
            raise RenderError("Unsupported audio packet layout.")
        packets.append((pos, size, duration))
    if not packets or packets[-1][2] > FRAME:
        raise RenderError("Incomplete audio packet sequence.")
    return [(p, n, FRAME) for p, n, t in packets[:-1]] + packets[-1:]


def box(kind, data):
    return pack(">I4s", 8 + len(data), kind) + data


def header(stream):
    """Use the patch encoder's exact AudioSpecificConfig and timescale."""
    data = b""
    for kind in (b"ftyp", b"moov"):
        prefix = stream.read(8)
        size = int.from_bytes(prefix[:4], "big")
        if prefix[4:] != kind or not 8 <= size <= 65536:
            raise RenderError("Unexpected encoder header.")
        data += prefix + stream.read(size - 8)
    return data


def fragment(sequence, timestamp, packets, audio):
    """One relative-offset ISO BMFF run, with explicit sizes and durations."""
    mfhd = box(b"mfhd", pack(">II", 0, sequence))
    tfhd = box(b"tfhd", pack(">II", 0x020000, 1))
    tfdt = box(b"tfdt", pack(">IQ", 1 << 24, timestamp))
    entries = b"".join(pack(">II", t, n) for _, n, t in packets)

    def moof(offset):
        trun = box(b"trun", pack(">III", 0x301, len(packets), offset) + entries)
        return box(b"moof", mfhd + box(b"traf", tfhd + tfdt + trun))

    return moof(len(moof(0)) + 8) + box(b"mdat", audio)


def splice(parent, patch, dest, first, last, count, check, original):
    # Include packet boundaries in the digest. The final remux must preserve
    # every payload, including all old packets outside [first, last).
    fresh = packet_table(patch)
    skip = CONTEXT + 1  # discard encoder priming exactly once
    if not (0 < first < last < len(original) and len(fresh) == skip + count + CONTEXT):
        raise RenderError("Unexpected splice packet count.")
    pieces = [
        (parent, original[:first]),
        (patch, fresh[skip : skip + count]),
        (parent, original[last:]),
    ]
    expected = sha256()
    timestamp = seq = 0
    with dest.open("wb") as output, patch.open("rb") as encoded:
        output.write(header(encoded))
        for path, packets in pieces:
            with (
                path.open("rb") as source,
                mmap.mmap(source.fileno(), 0, access=mmap.ACCESS_READ) as data,
            ):
                for i in range(0, len(packets), 512):
                    check()
                    block = packets[i : i + 512]
                    seq += 1
                    payload = packet_bytes(data, block, expected)
                    output.write(fragment(seq, timestamp, block, payload))
                    timestamp += sum(t for _, _, t in block)
    return expected.digest(), timestamp, len(original) - last + first


def packet_bytes(data, packets, digest):
    result = bytearray()
    for pos, size, _ in packets:
        chunk = data[pos : pos + size]
        if len(chunk) != size:
            raise RenderError("Truncated audio packet.")
        digest.update(pack(">I", size))
        digest.update(chunk)
        result.extend(chunk)
    return result


def patch_command(source, parent, compiled, patch, clock):
    first, last = compiled["first"], compiled["last"]
    count = last - first + compiled["shift"]
    inputs, graph = compile_graph(source, compiled["window"])
    side = CONTEXT * FRAME
    fade = FADE * FRAME
    total = count * FRAME
    # Decode small parent handles, with decoder pre-roll. Even after a cue
    # change the PCM next to each copied packet is from that exact recording.
    for i, start in enumerate((first * FRAME - side, last * FRAME - side - fade), 2):
        pre = min(8 * FRAME, start)
        inputs += [
            "-ss",
            f"{clock[(start - pre) // FRAME] / RATE:.9f}",
            "-t",
            f"{(pre + 2 * side + fade + FRAME) / RATE:.9f}",
            "-i",
            str(parent),
        ]
        graph += (
            f";[{i}:a]atrim=start_sample={pre}:end_sample={pre + 2 * side + fade},"
            f"asetpts=N/SR/TB[edge{i}]"
        )
    graph += (
        f";[delivery]atrim=start_sample={side}:end_sample={total - side},asetpts=N/SR/TB[mid]"
        f";[edge2][mid]acrossfade=ns={fade}[front]"
        f";[front][edge3]acrossfade=ns={fade}[cut]"
    )
    return [
        "-filter_complex_threads",
        "1",
        *inputs,
        "-filter_complex",
        graph,
        "-map",
        "[cut]",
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
        "-movflags",
        "+empty_moov+default_base_moof+frag_keyframe",
        str(patch),
    ]


def render_edit(
    source, parent, compiled, directory: Path, *, cancelled=lambda: False, deadline_s=780,
    on_stage=lambda stage: None,
):
    start = time.monotonic()
    directory.mkdir(parents=True, exist_ok=False)
    patch = directory / "patch.mp4"
    stream = directory / "splice.mp4"
    final = directory / "mix.m4a"
    first, last = compiled["first"], compiled["last"]
    count = last - first + compiled["shift"]

    def check():
        if cancelled() or time.monotonic() - start > deadline_s:
            raise RenderError("Mix edit cancelled or timed out.")

    def run(name, args):
        check()
        log = directory / (name + ".log")
        with (
            log.open("w") as out,
            subprocess.Popen(
                ["ffmpeg", "-nostdin", "-nostats", "-hide_banner", "-y", *args],
                stdout=subprocess.DEVNULL,
                stderr=out,
            ) as process,
        ):
            try:
                while process.poll() is None:
                    check()
                    time.sleep(0.04)
            finally:
                if process.poll() is None:
                    process.kill()
        if process.returncode:
            raise RenderError(f"Audio {name} failed. The original mix is unchanged.")
        return log.read_text()

    if len(compiled["window"]["segments"]) != 2 or count <= 0:
        raise RenderError("Invalid edit window.")
    version, _ = require_ffmpeg()
    clock = []
    original = packet_table(parent, clock)
    if last >= len(original) - CONTEXT:
        raise RenderError("The original recording is too short for this edit.")
    check()
    on_stage("rendering")
    master = parse_loudness(run("patch", patch_command(source, parent, compiled, patch, clock)))
    on_stage("stitching")
    expected, duration, reused = splice(
        parent, patch, stream, first, last, count, check, original
    )
    run(
        "remux",
        [
            "-i",
            str(stream),
            "-map",
            "0:a:0",
            "-c:a",
            "copy",
            "-movflags",
            "+faststart",
            str(final),
        ],
    )
    on_stage("verifying")
    packets = packet_table(final)
    actual = sha256()
    with (
        final.open("rb") as handle,
        mmap.mmap(handle.fileno(), 0, access=mmap.ACCESS_READ) as data,
    ):
        for i in range(0, len(packets), 512):
            check()
            packet_bytes(data, packets[i : i + 512], actual)
    if (
        actual.digest() != expected
        or sum(p[2] for p in packets) != duration
        or abs(duration - FRAME - compiled["plan"]["estimated_duration_s"] * RATE)
        > len(compiled["plan"]["transitions"]) * FRAME / 2 + 2
    ):
        raise RenderError("The edited audio did not match the validated packet timeline.")
    # All unchanged packets already passed the parent's completion gate.
    # Decode the replacement and both joins, including AAC overlap state.
    scan = parse_loudness(
        run(
            "verification",
            [
                "-ss",
                f"{max(0, (first - 8) * FRAME / RATE):.9f}",
                "-t",
                f"{(count + 16) * FRAME / RATE:.9f}",
                "-i",
                str(final),
                "-af",
                "ebur128=peak=true:framelog=verbose",
                "-f",
                "null",
                "-",
            ],
        )
    )
    if any(m["true_peak"] is None or m["true_peak"] > -1 for m in (master, scan)):
        raise RenderError("This edit exceeds the true peak limit. Try a different cue.")
    if any(
        sha256_file(source / (s["track_id"] + ".mp3")) != s["track_id"]
        for s in compiled["window"]["segments"]
    ):
        raise RenderError("Source changed during editing.")
    check()
    return dict(
        schema="resonant/transition-edit/1",
        status="complete",
        ffmpeg=version,
        bitrate=BITRATE,
        duration_s=duration / RATE,
        wall_s=time.monotonic() - start,
        hashes={"mix.m4a": sha256_file(final)},
        first_packet=first,
        replaced_packets=last - first,
        encoded_packets=count,
        reused_packets=reused,
        patch_measurements={"master": master, "aac": scan},
    )

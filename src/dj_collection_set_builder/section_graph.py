"""Generate a sample-counted FFmpeg graph from a private section plan."""

from .section_mix import RATE, VERSION, phrase_samples


def samples(seconds):
    return round(seconds * RATE)


def fade(direction, start, count):
    return f"afade=t={direction}:ss={start}:ns={count}"


def loop_graph(filters, source, segment, size, rate, deck):
    """Repeat measured phrases after stretching. Preserve the exact beat count.

    Each extra copy borrows 5 ms before the loop IN and crossfades it
    against the previous tail. The first downbeat stays on the grid.
    """
    for n, loop in enumerate(segment.get("loops", [])):
        prefix = f"lp{deck}_{n}"
        length = samples(loop["length_s"] / rate)
        start = samples((loop["start_s"] - segment["start_s"]) / rate)
        stop = start + length
        handle = samples(0.005)
        if start < 0 or stop > size + 1:
            raise ValueError("Loop exceeds available source handles.")
        repeats = loop["repeats"]
        # Original up to OUT, additional copies, then continue past OUT.
        # With a loop right on the entry cue borrow the handle AFTER
        # the phrase instead. Overlap cancels the borrowed samples.
        pre = min(handle, start)
        post = handle - pre
        if stop + post > size + 1:
            raise ValueError("Loop exceeds available source handles.")
        spans = [(0, stop + post)] + [(start - pre, stop + post)] * (repeats - 1)
        spans.append((start - pre, size))
        filters.append(
            source
            + f"asplit={len(spans)}"
            + "".join(f"[{prefix}s{k}]" for k in range(len(spans)))
        )
        for k, (a, b) in enumerate(spans):
            filters.append(
                f"[{prefix}s{k}]atrim=start_sample={a}:end_sample={b},"
                f"asetpts=N/SR/TB[{prefix}p{k}]"
            )
        source = f"[{prefix}p0]"
        for k in range(1, len(spans)):
            filters.append(source + f"[{prefix}p{k}]acrossfade=ns={handle}[{prefix}r{k}]")
            source = f"[{prefix}r{k}]"
        size += repeats * length
    return source, size


def compile_graph(source, plan):
    segments, joins = plan["segments"], plan["transitions"]
    if plan["engine"] != VERSION or len(joins) != len(segments) - 1:
        raise ValueError("Unexpected section plan")
    for i, join in enumerate(joins):
        slower = min(s["target_bpm"] for s in segments[i : i + 2])
        bars = join["duration_bars"]
        if bars not in (8, 16, 32) or samples(join["overlap_s"]) < phrase_samples(bars, slower):
            raise ValueError("Rendered overlap would be shorter than the declared phrase")
    inputs, filters, parts = [], [], []
    for i, s in enumerate(segments):
        path = source / (s["track_id"] + ".mp3")
        span = s["end_s"] - s["start_s"]
        rate = s["target_bpm"] / s["source_bpm"]
        size = samples(span / rate)
        inputs.extend(
            [
                "-threads",
                "1",
                "-ss",
                f"{s['start_s']:.9f}",
                "-t",
                f"{span:.9f}",
                "-i",
                str(path),
            ]
        )
        chain = [
            "aresample=44100",
            "aformat=sample_fmts=fltp:channel_layouts=stereo",
            "asetpts=PTS-STARTPTS",
        ]
        if abs(rate - 1) > 1e-9:
            chain.append(f"atempo={rate:.12f}")
        chain.extend(
            [
                f"volume={s['gain_db']:.9f}dB",
                f"apad=whole_len={size}",
                f"atrim=end_sample={size}",
                "asetpts=N/SR/TB",
                "asetnsamples=n=4096:p=0",
            ]
        )
        signal = f"[{i}:a:0]" + ",".join(chain) + ","
        if s.get("loops"):
            # Only the revised pair enters this branch.
            filters.append(signal + f"anull[base{i}]")
            signal, size = loop_graph(filters, f"[base{i}]", s, size, rate, i)
        low, channel = [], []
        head = tail = 0
        if i:
            entry = joins[i - 1]
            head = samples(entry["overlap_s"])
            low.append(fade("in", samples(entry["swap_s"]), samples(entry["ramp_s"])))
            channel.append(fade("in", samples(entry.get("entry_s", 0)), samples(entry["attack_s"])))
        if i < len(joins):
            exit_cue = joins[i]
            tail = samples(exit_cue["overlap_s"])
            ramp = samples(exit_cue["ramp_s"])
            low.append(fade("out", size - tail + samples(exit_cue["swap_s"]) - ramp, ramp))
            hold = samples(exit_cue["hold_s"])
            end = samples(exit_cue.get("exit_s", exit_cue["overlap_s"]))
            channel.append(fade("out", size - tail + hold, end - hold))
        if plan.get("technique"):
            # Soften the exposed edges of the two short excerpts.
            channel.append(fade("out" if i else "in", size - samples(.18) if i else 0, samples(.18)))
        # Run the crossover continuously to avoid phase jumps at the splice.
        filters.append(signal + f"acrossover=split=180:order=4th[b{i}][h{i}]")
        filters.append(f"[b{i}]" + ",".join(low) + f"[l{i}]")
        ranges = [
            (0, head, f"in{i}"),
            (head, size - tail, f"body{i}"),
            (size - tail, size, f"out{i}"),
        ]
        ranges = [(a, b, k) for a, b, k in ranges if b > a]
        filters.append(
            f"[l{i}][h{i}]amix=inputs=2:normalize=0,"
            + ",".join(channel)
            + f",asplit={len(ranges)}"
            + "".join(f"[src{k}]" for _, _, k in ranges)
        )
        for start, end, label in ranges:
            filters.append(
                f"[src{label}]atrim=start_sample={start}:end_sample={end},asetpts=N/SR/TB[{label}]"
            )
        if i:
            filters.append(f"[out{i - 1}][in{i}]amix=inputs=2:normalize=0[join{i}]")
            parts.append(f"[join{i}]")
        parts.append(f"[body{i}]")
    filters.append(
        "".join(parts) + f"concat=n={len(parts)}:v=0:a=1,volume=-3dB,aresample=176400,"
        "alimiter=limit=0.794328:attack=5:release=80:level=false:latency=true,aresample=44100,"
        "ebur128=peak=true:framelog=verbose[delivery]"
    )
    return inputs, ";".join(filters)

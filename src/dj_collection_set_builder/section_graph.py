"""Generate a sample-counted FFmpeg graph from a private section plan."""

from itertools import pairwise
from math import isfinite

from .lab_effects import inserts, pitch_chain, send_tail
from .recipe_catalog import CATALOG
from .section_mix import RATE, VERSION, duration_s, phrase_samples, speed


def samples(seconds):
    return round(seconds * RATE)


def fade(direction, start, count):
    return f"afade=t={direction}:ss={start}:ns={count}"


def channel_fade(join, direction, start, count):
    return fade(direction, start, count) + (
        ":curve=qsin" if join.get("curve") == "qsin" else ""
    )


def upper_fade(join, direction, start, count):
    # The opposite channel is coming up or fading out. This deck keeps
    # its bass, with a sample-smooth partial fade above the crossover.
    floor = 10 ** (-join["upper_cut_db"] / 20)
    return fade(direction, start, count) + f":curve=qsin:silence={floor:.9f}"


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
            filters.append(
                source + f"[{prefix}p{k}]acrossfade=ns={handle}[{prefix}r{k}]"
            )
            source = f"[{prefix}r{k}]"
        size += repeats * length
    return source, size


def tempo_graph(filters, source, segment, deck, size):
    """Pitch-preserving time stretch with sample-anchored, overlapping handles.

    Repeated commands to one atempo filter accumulate phase error. Integrate
    smoothstep on the output clock and re-anchor every interval independently.
    Pre-roll warms up the stretcher. The extra tails cancel in the crossfades.
    """
    a = speed(segment)
    ramp = segment.get("tempo_ramp")
    if not ramp:
        return source if abs(a - 1) <= 1e-9 else source + f"atempo={a:.12f},"
    b = speed(ramp)
    offset = ramp["start_s"] - segment["start_s"]
    length = 2 * (ramp["end_s"] - ramp["start_s"]) / (a + b)
    if not isfinite(length) or length <= 0 or 1.5 * abs(b - a) > 0.005001 * length:
        raise ValueError("Unsafe tempo slew")
    nodes = ramp["points"]
    if not 5 <= len(nodes) <= 53 or tuple(nodes[0]) != (ramp["start_s"], 0):
        raise ValueError("Invalid tempo nodes")
    if (
        abs(nodes[-1][0] - ramp["end_s"]) > 1 / RATE
        or abs(nodes[-1][1] - length) > 1 / RATE
    ):
        raise ValueError("Tempo nodes do not span the ramp")
    points = [(0, 0)]
    for position, t in nodes:
        points.append((samples(position - segment["start_s"]), samples(offset / a + t)))
    points.append((samples(segment["end_s"] - segment["start_s"]), size))
    prefix = f"t{deck}_"
    filters.append(
        source
        + f"asetnsamples=n=8192:p=0,asplit={len(points) - 1}"
        + "".join(f"[{prefix}s{i}]" for i in range(len(points) - 1))
    )
    handle, warm = samples(0.015), samples(0.08)
    for i, ((first, start), (last, end)) in enumerate(pairwise(points)):
        if end - start <= 2 * (warm + handle) or last <= first:
            raise ValueError("Insufficient tempo handles")
        rate = (last - first) / (end - start)
        if abs(rate - 1) > 0.0701:
            raise ValueError("Tempo interval exceeds the stretch limit")
        rate = max(0.93, min(1.07, rate))  # remove sub-sample rounding overshoot
        pre = warm + handle if start else 0
        n = end - start + (handle if start else 0) + (handle if end < size else 0)
        skip = warm if start else 0
        filters.append(
            f"[{prefix}s{i}]atrim=start_sample={first - round(pre * rate)}:"
            f"end_sample={last + round((warm + handle) * rate)},asetpts=N/SR/TB,"
            f"atempo={rate:.12f},apad=whole_len={n + skip},"
            f"atrim=start_sample={skip}:end_sample={n + skip},asetpts=N/SR/TB[{prefix}p{i}]"
        )
        if not i:
            result = f"[{prefix}p0]"
        else:
            filters.append(
                result + f"[{prefix}p{i}]acrossfade=ns={handle * 2}[{prefix}r{i}]"
            )
            result = f"[{prefix}r{i}]"
    return result


def _effect(filters, source, prefix, build, *args):
    """Scope private graph labels and cutoff commands to one side of one join."""
    steps = []
    result = build(steps, "[input]", *args)
    if not steps:
        return source

    def scoped(step):
        return (
            step.replace("[", "[" + prefix)
            .replace("@sweep", "@" + prefix + "sweep")
            .replace(f"[{prefix}input]", source)
        )

    filters.extend(scoped(step) for step in steps)
    return scoped(result)


def compile_graph(source, plan):
    segments, joins = plan["segments"], plan["transitions"]
    recipe = plan.get("recipe")
    if recipe and (len(segments) != 2 or not plan.get("technique")):
        raise ValueError("Recipes require a Mix Lab pair")
    if plan["engine"] != VERSION or len(joins) != len(segments) - 1:
        raise ValueError("Unexpected section plan")
    for i, join in enumerate(joins):
        left, right = segments[i : i + 2]
        exit = left.get("tempo_ramp", left)
        slower = min(exit["target_bpm"], right["target_bpm"])
        if (
            join["style"] == "section_eq_v1"
            and exit["target_bpm"] != right["target_bpm"]
        ):
            raise ValueError("Beatmatched decks must share a transition tempo")
        tail = right.get("tempo_ramp")
        if (
            "tempo_ramp" in left
            and left["end_s"] - exit["end_s"]
            < join["overlap_s"] * speed(exit) - 1 / RATE
        ) or (
            tail
            and tail["start_s"] - right["start_s"]
            < join["overlap_s"] * speed(right) - 1 / RATE
        ):
            raise ValueError("Tempo change intersects a blend")
        bars = join["duration_bars"]
        if bars not in (8, 16, 32) or samples(join["overlap_s"]) < phrase_samples(
            bars, slower
        ):
            raise ValueError(
                "Rendered overlap would be shorter than the declared phrase"
            )
    inputs, filters, parts = [], [], []
    for i, s in enumerate(segments):
        path = source / (s["track_id"] + ".mp3")
        span = s["end_s"] - s["start_s"]
        rate = speed(s)
        size = samples(duration_s(s))
        if s.get("loops") and s.get("tempo_ramp"):
            raise ValueError("Render loops only in the isolated edit window")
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
        source_label = f"[{i}:a:0]" + ",".join(chain) + ","
        pitch = pitch_chain(s, recipe["pitchB" if i else "pitchA"]) if recipe else ""
        signal = (
            source_label + pitch
            if pitch
            else tempo_graph(filters, source_label, s, i, size)
        )
        chain = [
            f"volume={s['gain_db']:.9f}dB",
            f"apad=whole_len={size}",
            f"atrim=end_sample={size}",
            "asetpts=N/SR/TB",
            "asetnsamples=n=4096:p=0",
        ]
        signal += ",".join(chain) + ","
        if s.get("loops"):
            # Loops are applied after stretch on the output clock.
            filters.append(signal + f"anull[base{i}]")
            signal, size = loop_graph(filters, f"[base{i}]", s, size, rate, i)
        entry = joins[i - 1] if i else {}
        exit_cue = joins[i] if i < len(joins) else {}
        incoming = recipe if recipe and entry else CATALOG.get(entry.get("recipe_name"))
        outgoing = (
            recipe if recipe and exit_cue else CATALOG.get(exit_cue.get("recipe_name"))
        )
        exit_bpm = s.get("tempo_ramp", s)["target_bpm"]
        if (incoming or outgoing) and not s.get("loops"):
            filters.append(signal + f"anull[base{i}]")
            signal = f"[base{i}]"
        if incoming:
            signal = _effect(
                filters,
                signal,
                f"in{i}_",
                inserts,
                incoming,
                entry,
                1,
                size,
                s["target_bpm"],
            )
        if outgoing:
            signal = _effect(
                filters,
                signal,
                f"out{i}_",
                inserts,
                outgoing,
                exit_cue,
                0,
                size,
                exit_bpm,
            )
        low, upper, channel = [], [], []
        head = tail = 0
        if entry:
            head = samples(entry["overlap_s"])
            low.append(fade("in", samples(entry["swap_s"]), samples(entry["ramp_s"])))
            channel.append(
                channel_fade(
                    entry,
                    "in",
                    samples(entry.get("entry_s", 0)),
                    samples(entry["attack_s"]),
                )
            )
            if entry.get("upper_cut_db"):
                hold = samples(entry.get("upper_end_s", entry["hold_s"]))
                release = samples(0.2) if "upper_end_s" in entry else head - hold
                upper.append(upper_fade(entry, "in", hold, release))
        if exit_cue:
            tail = samples(exit_cue["overlap_s"])
            ramp = samples(exit_cue["ramp_s"])
            low.append(
                fade("out", size - tail + samples(exit_cue["swap_s"]) - ramp, ramp)
            )
            hold = samples(exit_cue["hold_s"])
            end = samples(exit_cue.get("exit_s", exit_cue["overlap_s"]))
            channel.append(
                channel_fade(exit_cue, "out", size - tail + hold, end - hold)
            )
            if exit_cue.get("upper_cut_db"):
                start = size - tail + samples(exit_cue.get("upper_start_s", 0))
                attack = samples(
                    0.2 if "upper_start_s" in exit_cue else exit_cue["attack_s"]
                )
                upper.append(upper_fade(exit_cue, "out", start, attack))
        if plan.get("technique"):
            # Soften the exposed edges of the two short excerpts.
            channel.append(
                fade(
                    "out" if i else "in",
                    size - samples(0.18) if i else 0,
                    samples(0.18),
                )
            )
        # Run the crossover continuously to avoid phase jumps at the splice.
        if "band_s" in entry or "band_s" in exit_cue:
            filters.append(
                signal + f"acrossover=split='180 2500':order=4th[b{i}][mid{i}][high{i}]"
            )
            for band in ("mid", "high"):
                moves = []
                for join, direction, origin in (
                    (entry, "in", 0),
                    (exit_cue, "out", size - tail),
                ):
                    if "band_s" in join:
                        width = samples(join["band_s"])
                        at = origin + samples(join[band + "_s"])
                        moves.append(fade(direction, at - width, width * 2))
                filters.append(f"[{band}{i}]" + ",".join(moves) + f"[{band}eq{i}]")
            filters.append(f"[mideq{i}][higheq{i}]amix=inputs=2:normalize=0[h{i}]")
        else:
            filters.append(signal + f"acrossover=split=180:order=4th[b{i}][h{i}]")
        filters.append(f"[b{i}]" + ",".join(low) + f"[l{i}]")
        ranges = [
            (0, head, f"in{i}"),
            (head, size - tail, f"body{i}"),
            (size - tail, size, f"out{i}"),
        ]
        ranges = [(a, b, k) for a, b, k in ranges if b > a]
        high = f"[h{i}]"
        if upper:
            filters.append(high + ",".join(upper) + f"[upper{i}]")
            high = f"[upper{i}]"
        mixed = f"[l{i}]{high}amix=inputs=2:normalize=0," + ",".join(channel) + ","
        if outgoing and outgoing["tail"] != "off":
            filters.append(mixed + f"anull[sendbus{i}]")
            stop = size - tail + samples(exit_cue["swap_s"])
            beat = samples(60 / exit_bpm)
            if outgoing["blend"] == "dip":
                stop -= 2 * beat
            mixed = _effect(
                filters,
                f"[sendbus{i}]",
                f"send{i}_",
                send_tail,
                outgoing["tail"],
                stop,
                beat,
                size,
            )
        filters.append(
            mixed + f"asplit={len(ranges)}" + "".join(f"[src{k}]" for _, _, k in ranges)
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

"""FFmpeg moves for Mix Lab. All times here are on a stretched deck's clock."""

from .section_mix import RATE, speed


def pitch_chain(segment, mode):
    """Apply pitch by resampling, then compensate duration in the stretcher."""
    if mode == "lock":
        return ""
    factor = (
        speed(segment)
        if mode == "vinyl"
        else 2 ** ({"down2": -2, "down": -1, "up": 1, "up2": 2}[mode] / 12)
    )
    hz = round(RATE * factor)
    chain = f"asetrate={hz},aresample={RATE},"
    if mode != "vinyl":
        chain += f"atempo={speed(segment) * RATE / hz:.12f},"
    return chain


def _platter(filters, source, mode, stop, beat):
    """Slip for one beat, then return to the running deck.

    Traverse short source slices at signed speeds. Each splice borrows
    handles on both sides so the move never changes the deck clock.
    """
    rates = {
        "reverse": [-1],
        "brake": [1 - i / 12 for i in range(12)],
        "spin": [-0.6, -1.2, -2, -2.6, -2.1, -1.6, -1.2, -0.8, -0.5, -0.3],
        "scratch": [1.5, 0.7, -0.8, -1.4, 1.5, 1, -0.9, -1.6],
    }[mode]
    start = stop - beat
    handle = min(220, beat // (4 * len(rates)))
    count = len(rates) + 2
    filters.append(
        source + f"asplit={count}" + "".join(f"[turn{i}]" for i in range(count))
    )
    filters.append(f"[turn0]atrim=end_sample={start + handle},asetpts=N/SR/TB[wheel0]")
    cursor = stop if rates[0] < 0 else start
    for i, rate in enumerate(rates):
        first, last = (round(k * beat / len(rates)) for k in (i, i + 1))
        end = cursor + (last - first) * rate
        left = round(min(cursor, end) - abs(rate) * handle)
        right = round(max(cursor, end) + abs(rate) * handle)
        size = last - first + 2 * handle
        reverse = "areverse," if rate < 0 else ""
        filters.append(
            f"[turn{i + 1}]atrim=start_sample={left}:end_sample={right},asetpts=N/SR/TB,"
            f"{reverse}asetrate={round(RATE * abs(rate))},aresample={RATE},"
            f"apad=whole_len={size},atrim=end_sample={size},asetpts=N/SR/TB[wheel{i + 1}]"
        )
        cursor = end
    filters.append(
        f"[turn{count - 1}]atrim=start_sample={stop - handle},asetpts=N/SR/TB[wheel{count - 1}]"
    )
    result = "[wheel0]"
    for i in range(1, count):
        filters.append(f"{result}[wheel{i}]acrossfade=ns={2 * handle}[slip{i}]")
        result = f"[slip{i}]"
    return result


def _sweep(filters, source, mode, start, end, deck):
    # Send a logarithmic cutoff sweep to this instance only. Blend back to
    # untouched signal outside the window, including B's solo.
    name, low, high = {
        "high": ("highpass", 30, 1600),
        "low": ("lowpass", 350, 17000),
        "band": ("bandpass", 450, 3300),
    }[mode]
    if (mode == "low") != bool(deck):
        low, high = high, low
    target = f"{name}@sweep{deck}"
    commands = ";".join(
        f"{(start + (end - start) * i / 64) / RATE:.6f} {target} frequency {low * (high / low) ** (i / 64):.2f}"
        for i in range(1, 65)
    )
    fade = min(round(0.12 * RATE), (end - start) // 2)
    at = end - fade if deck else start
    dry, wet = ("in", "out") if deck else ("out", "in")
    filters.append(f"{source}asplit[dry{deck}][wet{deck}]")
    filters.append(f"[dry{deck}]afade=t={dry}:ss={at}:ns={fade}[flat{deck}]")
    filters.append(
        f"[wet{deck}]asetnsamples=n=1024:p=0,asendcmd=c='{commands}',"
        f"{target}=frequency={low},afade=t={wet}:ss={at}:ns={fade}[swept{deck}]"
    )
    filters.append(f"[flat{deck}][swept{deck}]amix=inputs=2:normalize=0[filter{deck}]")
    return f"[filter{deck}]"


def _modulate(filters, source, recipe, stop, beat, size):
    """Bring in the wet channel over the last four beats before the switch."""
    effects = []
    color, rhythm = recipe["color"], recipe["rhythm"]
    if color != "off":
        effects.append(
            {
                "phase": "aphaser=in_gain=.6:out_gain=.6:delay=3:decay=.45:speed=.7",
                "flange": "flanger=delay=1:depth=5:regen=35:speed=.4",
                "chorus": "chorus=.65:.82:35|48:.32|.28:.3|.45:1.5|2",
                "crush": "acrusher=bits=6:samples=5:mix=.75",
            }[color]
        )
    if rhythm == "pan":
        effects.append(f"apulsator=hz={RATE / (2 * beat):.9f}:amount=.8")
    elif rhythm != "off":
        # A short cosine shoulder keeps the chopper away from hard discontinuities.
        period = beat / (2 if rhythm == "chop" else 1)
        phase = f"(n+{beat * 8 - stop})*2*PI/{period}"
        gain = (
            f".65-.35*cos({phase})"
            if rhythm == "pump"
            else f".12+.88*clip(.5+6*sin({phase}),0,1)"
        )
        effects.append(
            f"aformat=channel_layouts=stereo,aeval=exprs='val(ch)*({gain})':c=stereo,"
            "aformat=sample_fmts=fltp:channel_layouts=stereo"
        )
    if not effects:
        return source
    start = stop - 4 * beat
    fade = beat // 2
    filters.append(source + "asplit[dryfx][wetfx]")
    filters.append("[dryfx]asplit[dryhead][drytail]")
    filters.append(f"[dryhead]afade=t=out:ss={start}:ns={fade}[pre]")
    filters.append(f"[drytail]afade=t=in:ss={stop}:ns={fade}[post]")
    filters.append(
        "[wetfx]"
        + ",".join(effects)
        + f",afade=t=in:ss={start}:ns={fade},afade=t=out:ss={stop}:ns={fade},"
        f"atrim=end_sample={size}[fx]"
    )
    filters.append("[pre][post][fx]amix=inputs=3:normalize=0:duration=first[mod]")
    return "[mod]"


def inserts(filters, source, recipe, join, deck, size, tempo):
    beat = round(60 * RATE / tempo)
    origin = 0 if deck else size - round(join["overlap_s"] * RATE)
    stop = origin + round(join["swap_s"] * RATE)
    if not deck:
        if recipe["blend"] == "dip":
            stop -= 2 * beat
        if recipe["platter"] != "off":
            source = _platter(filters, source, recipe["platter"], stop, beat)
        source = _modulate(filters, source, recipe, stop, beat, size)
    mode = recipe["filterB" if deck else "filterA"]
    if mode != "off":
        start = stop if deck else stop - 4 * beat
        source = _sweep(filters, source, mode, start, start + 4 * beat, deck)
    return source


def send_tail(filters, source, mode, stop, beat, size):
    """Throw the last two beats of A post-fader. Let the return ring over B."""
    filters.append(source + "asplit[direct][send]")
    filters.append(
        f"[send]afade=t=in:ss={stop - 2 * beat}:ns={beat // 4},"
        f"afade=t=out:ss={stop - 220}:ns=220,highpass=f=190,lowpass=f=6000[throw]"
    )
    if mode in ("room", "hall"):
        # A deterministic, stereo decaying impulse with a 22 ms predelay.
        length = 0.55 if mode == "room" else 1.8
        filters.append(
            f"anoisesrc=color=white:seed=31:r={RATE}:d={length},"
            f"afade=t=out:d={length}:curve=exp,pan=stereo|c0=c0|c1=c0,"
            "adelay=22|31[ir]"
        )
        filters.append("[throw][ir]afir=irnorm=2:wet=.4[return]")
    else:
        delay = round(
            beat * {"half": 0.5, "dotted": 0.75, "echo": 1, "dub": 1, "ping": 0.5}[mode]
        )
        filters.append("[throw]asplit=4[t1][t2][t3][t4]")
        for n in range(1, 5):
            color = ""
            if mode == "ping":
                color = (
                    "pan=stereo|c0=c0|c1=0*c1,"
                    if n % 2
                    else "pan=stereo|c0=0*c0|c1=c1,"
                )
            if mode == "dub":
                color = f"lowpass=f={3200 / n},highpass=f=350,"
            filters.append(
                f"[t{n}]{color}adelay={delay * n}S:all=1,"
                f"volume={0.5 * 0.58 ** (n - 1):.6f}[tap{n}]"
            )
        filters.append("[tap1][tap2][tap3][tap4]amix=inputs=4:normalize=0[return]")
    filters.append(
        f"[direct][return]amix=inputs=2:normalize=0:duration=first,"
        f"atrim=end_sample={size}[tail]"
    )
    return "[tail]"

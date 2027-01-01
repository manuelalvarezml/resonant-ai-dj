"""Named Mix Lab settings. CI checks every field against the player catalog."""

from .lab_recipes import TOOLS

_PRESETS = {
    "Bass swap": {},
    "Long blend": {"blend": "layer"},
    "Crossfade": {"blend": "fade"},
    "Quick cut": {"blend": "cut", "bars": "8"},
    "One beat": {"blend": "beat", "bars": "8", "bass": "early"},
    "Fade through": {"blend": "dip", "bars": "8"},
    "Hold A": {"tempo": "a", "eq": "highs"},
    "Meet B": {"blend": "power", "tempo": "b", "filterB": "high"},
    "Vinyl ride": {"blend": "layer", "tempo": "a", "bass": "late", "pitchB": "vinyl"},
    "Highs first": {"blend": "layer", "bass": "late", "eq": "highs"},
    "Mid exchange": {"bars": "16", "bass": "early", "eq": "mids"},
    "Soft swap": {"blend": "power", "eq": "highs", "filterA": "low"},
    "Loop out": {"blend": "power", "loopA": "bar", "filterA": "high"},
    "Loop in": {"blend": "layer", "eq": "highs", "loopB": "double"},
    "Double loop": {"bass": "late", "eq": "mids", "loopA": "double", "loopB": "bar"},
    "Stutter cut": {"blend": "cut", "loopA": "half", "tail": "half"},
    "Beat build": {
        "blend": "beat",
        "tempo": "push",
        "loopA": "beat",
        "filterA": "high",
    },
    "Two-step": {"blend": "power", "loopA": "two", "loopB": "two", "rhythm": "pan"},
    "Low sweep": {"blend": "power", "bass": "early", "filterA": "low"},
    "High sweep": {"blend": "fade", "filterA": "high", "filterB": "high"},
    "Radio dial": {
        "blend": "beat",
        "filterA": "band",
        "filterB": "low",
        "color": "crush",
    },
    "Echo out": {"blend": "cut", "filterA": "high", "tail": "echo"},
    "Dotted exit": {"blend": "beat", "loopA": "two", "tail": "dotted"},
    "Dub throw": {"blend": "dip", "loopA": "bar", "filterA": "low", "tail": "dub"},
    "Room cut": {"blend": "cut", "color": "chorus", "tail": "room"},
    "Hall wash": {"blend": "dip", "filterA": "high", "tail": "hall"},
    "Stereo throw": {"blend": "beat", "rhythm": "pan", "tail": "ping"},
    "Gate out": {"blend": "fade", "filterB": "low", "rhythm": "gate"},
    "Chopped loop": {
        "blend": "cut",
        "loopA": "beat",
        "rhythm": "chop",
        "color": "flange",
    },
    "Pumping blend": {
        "tempo": "push",
        "eq": "highs",
        "rhythm": "pump",
        "color": "phase",
    },
    "Backspin": {"blend": "cut", "platter": "spin", "tail": "half"},
    "Brake stop": {"blend": "cut", "pitchA": "vinyl", "platter": "brake"},
    "Baby scratch": {"blend": "beat", "loopA": "beat", "platter": "scratch"},
    "Lift off": {"blend": "beat", "tempo": "push", "pitchA": "up", "filterA": "high"},
    "Slow burn": {"blend": "layer", "tempo": "pull", "eq": "mids", "pitchB": "down"},
    "Reverse drop": {
        "blend": "cut",
        "pitchA": "down2",
        "platter": "reverse",
        "tail": "echo",
    },
}
_DEFAULT = {key: values.split()[0] for key, values in TOOLS.items()}
CATALOG = {name: {**_DEFAULT, **changes} for name, changes in _PRESETS.items()}

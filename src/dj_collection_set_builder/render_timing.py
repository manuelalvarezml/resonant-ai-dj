"""Measured decoder-coordinate corrections, never inferred from MP3 metadata.

Raw analysis stays immutable. A correction applies only to its exact source AND
analysis record, and only with the decoder build used in the calibration. See
docs/LATINCORE_ALIGNMENT_FIX.md for the measurements and listening limitations.
"""

from .ingest import require_ffmpeg
from .render import RenderError

CALIBRATIONS = (
    {
        "id": "native-house-dance-soundfile-to-ffmpeg-20261027-v1",
        "source_sha256": "2030fd2c21c6b3dac4075f6a035d20aa524204414556e5839fbd4b97be7e4525",
        "evidence_sha256": "53b079cc98f0a7a67a9ce694cd1ada0eda0995fdb6448d3fa04f86d50a98131a",
        "reference_decoder": "soundfile",
        "render_decoder": "ffmpeg",
        "render_decoder_version": "8.0.1",
        # FFmpeg transients are 1105 samples later: increase source cues to align
        # the same musical instant. Do NOT delay the rendered stem by this amount.
        "offset_samples": 1105,
        "sample_rate_hz": 44100,
    },
)


def calibration_for(row):
    return next(
        (
            dict(c)
            for c in CALIBRATIONS
            if row.get("sha256") == c["source_sha256"]
            and row.get("evidence_sha256") == c["evidence_sha256"]
        ),
        None,
    )


def render_coordinates(row):
    """Translate a copy of both grids; constant offset preserves tempo/bar spans."""
    c = calibration_for(row)
    if c is None:
        return row
    version, _ = require_ffmpeg()
    if version != c["render_decoder_version"]:
        raise RenderError(
            f"Timing calibration {c['id']} needs FFmpeg {c['render_decoder_version']}; "
            f"found {version}. Recheck decoder alignment before rendering this source."
        )
    offset = c["offset_samples"] / c["sample_rate_hz"]
    return {
        **row,
        "beats_s": [x + offset for x in row["beats_s"]],
        "downbeats_s": [x + offset for x in row["downbeats_s"]],
    }

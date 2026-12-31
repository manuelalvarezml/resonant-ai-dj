"""Isolated Python 3.10 process for the pinned full harmonix-all ensemble."""
import hashlib
import json
import math
import os
from pathlib import Path
import subprocess
import sys
import time


def digest(path):
    h = hashlib.sha256()
    with Path(path).open('rb') as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b''):
            h.update(block)
    return h.hexdigest()


def save(path, data):
    path = Path(path)
    tmp = path.with_suffix('.tmp')
    tmp.write_text(json.dumps(data, indent=2, allow_nan=False) + '\n')
    tmp.replace(path)


def validate_segments(segments, duration):
    if not segments:
        raise ValueError('No sections returned')
    previous = 0.0
    labels = {'start', 'end', 'intro', 'outro', 'break', 'bridge', 'inst', 'solo', 'verse', 'chorus'}
    for segment in segments:
        start, end = float(segment['start']), float(segment['end'])
        if not all(math.isfinite(v) for v in (start, end)):
            raise ValueError('Non-finite boundary')
        if not (0 <= start < end <= duration + 0.15) or start < previous - 0.001:
            raise ValueError('Unordered/out-of-range boundary')
        if abs(start - previous) > 0.15 or segment['label'] not in labels:
            raise ValueError('Invalid label or gap in section coverage')
        previous = end
    if abs(previous - duration) > 0.15:
        raise ValueError('Section coverage does not reach the end of the full track')


def worker(config, track, source, work):
    """Keep upstream model/demixing; skip unused rhythm decoding and all other estimators."""
    for variable in ['OMP_NUM_THREADS', 'MKL_NUM_THREADS', 'OPENBLAS_NUM_THREADS', 'NUMBA_NUM_THREADS']:
        os.environ[variable] = str(config['threads'])
    from dataclasses import asdict
    import importlib.metadata
    import random
    import numpy as np
    import torch
    import demucs.separate
    from allin1.spectrogram import extract_spectrograms
    from allin1.models import load_pretrained_model
    import allin1.models.loaders as loaders
    from allin1.postprocessing import postprocess_functional_structure

    torch.set_num_threads(config['threads'])
    torch.set_num_interop_threads(1)
    random.seed(config['seed'])
    np.random.seed(config['seed'])
    torch.manual_seed(config['seed'])
    original_download = loaders.hf_hub_download
    weight_files = []

    def pinned_download(**kwargs):
        path = original_download(**kwargs, revision=config['weights_revision'])
        weight_files.append({'name': kwargs['filename'], 'sha256': digest(path)})
        return path

    loaders.hf_hub_download = pinned_download
    timings = {}
    total_start = time.monotonic()

    def timed(name, function):
        start = time.monotonic()
        result = function()
        timings[name] = time.monotonic() - start
        save(work / 'progress.json', {'stage_completed': name, 'timings_s': timings})
        return result

    wav = work / 'input.wav'
    decode_cmd = ['ffmpeg', '-nostdin', '-v', 'error', '-i', str(source),
                  '-map', '0:a:0', '-ac', '2', '-ar', '44100', '-c:a', 'pcm_f32le', str(wav)]
    timed('decode', lambda: subprocess.run(decode_cmd, check=True))
    duration = float(subprocess.check_output([
        'ffprobe', '-v', 'error', '-show_entries', 'format=duration',
        '-of', 'default=nw=1:nk=1', str(wav)], text=True))
    if abs(duration - track['duration_s']) > 0.15:
        raise ValueError('Decoded full-track duration differs from manifest')
    timed('demix', lambda: demucs.separate.main([
        '--out', str(work / 'demix'), '--name', 'htdemucs', '--device', 'cpu', str(wav)]))
    spec = timed('spectrogram', lambda: extract_spectrograms(
        [work / 'demix/htdemucs/input'], work / 'spec', multiprocess=False)[0])
    model = timed('model_load', lambda: load_pretrained_model(model_name='harmonix-all', device='cpu'))
    with torch.no_grad():
        tensor = timed('tensor_load', lambda: torch.from_numpy(np.load(spec)).unsqueeze(0))
        logits = timed('model_forward', lambda: model(tensor))
        sections = timed('section_postprocess', lambda: postprocess_functional_structure(logits, model.cfg))
    sections = [asdict(s) for s in sections]
    validate_segments(sections, duration)
    if digest(source) != track['sha256']:
        raise ValueError('Source changed during analysis')
    timings['worker_analysis_total'] = time.monotonic() - total_start
    result = {
        'schema': 'resonant/sections/1', 'authority': 'benchmark_estimate',
        'source_sha256': track['sha256'], 'duration_s': duration,
        'model': config['model'], 'upstream_commit': config['upstream_commit'],
        'weights_revision': config['weights_revision'], 'weight_files': weight_files,
        'device': 'cpu', 'seed': config['seed'], 'threads': config['threads'],
        'decoder': {'wav_sha256': digest(wav),
                    'ffmpeg': subprocess.check_output(['ffmpeg', '-version'], text=True).splitlines()[0]},
        'versions': {n: importlib.metadata.version(n) for n in ['allin1', 'torch', 'natten', 'demucs', 'madmom', 'numpy']},
        'segments': sections, 'timings_s': timings,
        'rhythm_policy': 'Beat This unchanged; shared AIO logits are not promoted to rhythm evidence',
        'time_origin_status': 'FFmpeg decoded WAV; alignment with existing renderer/grid still requires validation',
    }
    save(work / 'result.json', result)


if __name__ == "__main__":
    if sys.platform != "linux":
        raise SystemExit("Linux worker required")
    config = json.loads(Path(__file__).with_name("estimators.json").read_bytes())["allin1"]
    folder = Path(sys.argv[1])
    worker(config, json.loads((folder / "track.json").read_bytes()), folder / "audio/input.mp3", folder)

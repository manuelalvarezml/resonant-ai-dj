"""No network or audio. The optional pinned-model check runs in a fresh process."""
import hashlib
import os
from pathlib import Path
import subprocess
import sys
from types import SimpleNamespace

import pytest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
from runtime.encoder import WarmEncoder
from runtime import text_tower
from prompt_to_playlist import semantic_audio


def test_durable_hit_does_not_prefetch_load_or_rewrite(monkeypatch, tmp_path):
    monkeypatch.setenv('AWS_LAMBDA_FUNCTION_NAME', 'test')
    monkeypatch.setattr(semantic_audio, 'identity', lambda *_: 'encoder')
    def unexpected(*args):
        pytest.fail('Remote hit should skip prefetch, inference and write')
    monkeypatch.setattr(text_tower, 'prefetch', unexpected)
    row = dict(encoder='encoder', text='warm', embedding=[1.] * 512)
    store = SimpleNamespace(optional_json=lambda *_: row, put_json=unexpected)
    encoder = WarmEncoder(tmp_path)
    assert len(encoder.embeddings(['warm'], tmp_path/'cache', store)['embeddings']) == 1
    assert encoder.loads == 0


def test_read_ahead_not_used_for_another_checkpoint(tmp_path):
    (tmp_path/'manifest.json').write_text('{}')
    text_tower.prefetch(tmp_path)  # No checkpoint or library available.


def test_text_tower_matches_original(tmp_path):
    root = os.getenv('RESONANT_TEXT_TEST_MODELS')
    if not root:
        pytest.skip('Set RESONANT_TEXT_TEST_MODELS for offline float32 text comparison')
    assert hashlib.sha256((Path(root)/'manifest.json').read_bytes()).hexdigest() == text_tower.MANIFEST
    script = """
from pathlib import Path
import sys, torch, json
from runtime import model_loader, text_tower
from benchmark import TEXTS
from prompt_to_playlist.semantic_audio import model_manifest
root = Path(sys.argv[1])
model_manifest(root, verify=True)
model = (model_loader.load_reference if sys.argv[2]=='reference' else text_tower.load)(root)
sentences = TEXTS + ['Warm jazz piano, brushes and bass.', 'Música tranquila…', 'A '+245*'x ', 'A <pad> B']
with torch.inference_mode():
    rows = [model(texts=[text])[0].tolist() for text in sentences]
Path(sys.argv[3]).write_text(json.dumps(rows, allow_nan=False))
"""
    env = dict(os.environ, HF_HUB_OFFLINE='1', TRANSFORMERS_OFFLINE='1', PLAYLISTIQ_CPU_THREADS='2',
               TOKENIZERS_PARALLELISM='false', PYTHONPATH=os.pathsep.join([str(ROOT), str(Path(semantic_audio.__file__).parents[1])]))
    for mode in ('reference', 'fast'):
        subprocess.run([sys.executable, '-B', '-c', script, root, mode, str(tmp_path/mode)],
                       check=True, env=env, timeout=120)
    assert (tmp_path/'fast').read_bytes() == (tmp_path/'reference').read_bytes()

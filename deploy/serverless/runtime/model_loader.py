"""Digest-pinned cloud text model. Full asset hashes are checked at image build.

Rehashing the full checkpoint on Lambda's lazy filesystem timed out at 360s.
Check the manifest digest and file sizes at startup. Use the lightweight tower
only for the exact verified layout, retaining the original loader as a reference.
"""
import hashlib
import json
import os
from pathlib import Path
from prompt_to_playlist.semantic_audio import model_manifest

def load_packaged_model(root):
    doc_path=Path(os.environ.get('RESONANT_IDENTITY','/opt/resonant/identity.json'))
    doc=json.loads(doc_path.read_text())
    if Path(root).resolve() != (doc_path.parent/'models').resolve() or hashlib.sha256((Path(root)/'manifest.json').read_bytes()).hexdigest()!=doc['modelManifestSha256']:
        raise ValueError('Expected the verified immutable model bundle')
    os.environ['HF_HUB_OFFLINE']='1';os.environ['TRANSFORMERS_OFFLINE']='1'
    os.environ['TOKENIZERS_PARALLELISM']='false'
    model_manifest(root,verify=False)
    from . import text_tower
    if doc['modelManifestSha256'] == text_tower.MANIFEST:
        return text_tower.load(root)
    return load_reference(root)


def load_reference(root):
    import torch
    from muq import MuQMuLan
    from muq.muq_mulan.models.text import TextTransformerPretrained
    from muq.muq_mulan.models.mulan import MuLanModel
    from transformers import XLMRobertaConfig, XLMRobertaModel, AutoTokenizer
    torch.set_num_threads(int(os.environ.get('PLAYLISTIQ_CPU_THREADS','4')))
    class UnusedAudio(torch.nn.Module):
        def __init__(self,dim,depth):
            super().__init__();self.dim=dim;self.depth=depth
        def forward(self,*args,**kwargs):
            raise ValueError('This cloud encoder accepts text only')
    class LocalText(TextTransformerPretrained):
        def _init_pretrained_model(self):
            return XLMRobertaModel(XLMRobertaConfig.from_dict(json.loads((root/'xlm-roberta/config.json').read_text())))
        def _init_tokenizer(self):
            return AutoTokenizer.from_pretrained(str(root/'xlm-roberta'),local_files_only=True,trust_remote_code=False)
    class LocalMuLan(MuQMuLan):
        @classmethod
        def create_MuLan_from_config(cls, config, hf_hub_cache_dir=None):
            if config.mulan.hierarchical_contrastive_loss:
                raise ValueError('Unexpected model architecture')
            audio=UnusedAudio(config.audio_transformer.dim,config.audio_transformer.tf_depth)
            text=LocalText(model_name=config.text_model.name,model_dim=config.text_model.model_dim,**config.text_transformer,frozen_pretrained=False)
            return MuLanModel(audio_transformer=audio,text_transformer=text,**config.mulan)
    model=LocalMuLan(json.loads((root/'mulan/config.json').read_text()))
    state=torch.load(root/'mulan/pytorch_model.bin',map_location='cpu',weights_only=True,mmap=True)
    # Exclude only the unused audio tower. Keep the exact official MuLan text
    # forward/projection/normalization and enforce every remaining state key.
    audio_keys=[key for key in state if key.startswith('mulan.audio.')]
    if not audio_keys:raise ValueError('Expected the complete pinned MuLan checkpoint')
    for key in audio_keys:del state[key]
    model.load_state_dict(state,strict=True,assign=True)
    return model.eval().float()

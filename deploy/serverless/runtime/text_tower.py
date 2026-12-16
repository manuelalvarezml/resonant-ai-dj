"""Single-sentence CPU forward pass for the pinned MuQ-MuLan text tower.

Use the same torch operators and original float32 tensors without importing the
training, audio or general-purpose transformer stacks on a Lambda cache miss.
No batching: the original model mean-pools *all* tokens, including special ones.
"""
import hashlib
import json
import os

MANIFEST = '290d4489a8cf56321485950f838125b4d374c9dff50d78c106a8185850360070'
TEXT_LAYOUT = '50415411dd861dc90233be83be4c04836991691fe877d203ba9871c3bf41f052'


def load(root):
    import torch
    from tokenizers import Tokenizer
    torch.set_num_threads(int(os.environ.get('PLAYLISTIQ_CPU_THREADS', '2')))
    state = torch.load(root/'mulan/pytorch_model.bin', map_location='cpu', weights_only=True, mmap=True)
    weights = {k: v for k, v in state.items() if k.startswith('mulan.text')}
    layout = {k: [list(v.shape), str(v.dtype)] for k, v in weights.items()}
    encoded = json.dumps(layout, sort_keys=True, separators=(',', ':')).encode()
    if hashlib.sha256(encoded).hexdigest() != TEXT_LAYOUT:
        raise ValueError('Unexpected MuLan text tensor layout')
    tokenizer = Tokenizer.from_file(str(root/'xlm-roberta/tokenizer.json'))
    tokenizer.no_truncation()
    tokenizer.no_padding()

    @torch.inference_mode()
    def forward(*, texts):
        if len(texts) != 1:
            raise ValueError('Expected one unpadded sentence')
        ids = tokenizer.encode(texts[0]).ids
        if not 1 <= len(ids) <= 512:
            raise ValueError('Invalid XLM-R sentence length')
        return project(roberta(torch.tensor([ids]), weights), weights)

    return forward


def roberta(ids, weights):
    """XLM-R base with absolute positions, no dropout and one segment."""
    import torch
    from torch.nn import functional as F

    def linear(x, name):
        return F.linear(x, weights[name+'.weight'], weights[name+'.bias'])

    def norm(x, name):
        return F.layer_norm(x, (768,), weights[name+'.weight'], weights[name+'.bias'])

    def heads(x):
        return x.reshape(1, -1, 12, 64).transpose(1, 2)

    prefix = 'mulan.text.model.'
    emb = prefix+'embeddings.'
    # XLM-R reserves position 1 for the pad token, even if literal in the sentence.
    mask = ids.ne(1).int()
    positions = (mask.cumsum(1) * mask + 1).long()
    x = F.embedding(ids, weights[emb+'word_embeddings.weight'])
    x = x + weights[emb+'token_type_embeddings.weight'][0]
    x = norm(x + F.embedding(positions, weights[emb+'position_embeddings.weight']), emb+'LayerNorm')
    for index in range(12):
        layer = prefix+f'encoder.layer.{index}.'
        q, k, v = (heads(linear(x, layer+'attention.self.'+name)) for name in ('query', 'key', 'value'))
        attention = F.scaled_dot_product_attention(q, k, v).transpose(1, 2).reshape(1, -1, 768)
        x = norm(linear(attention, layer+'attention.output.dense') + x, layer+'attention.output.LayerNorm')
        hidden = F.gelu(linear(x, layer+'intermediate.dense'))
        x = norm(linear(hidden, layer+'output.dense') + x, layer+'output.LayerNorm')
    return x


def project(x, weights):
    """MuLan's eight residual attention/GEGLU blocks and normalized projection."""
    import torch
    from torch.nn import functional as F
    beta = x.new_zeros(768)

    def heads(tensor):
        return tensor.reshape(1, -1, 8, 64).transpose(1, 2)

    for index in range(8):
        layer = f'mulan.text.transformer.layers.{index}.'
        attn, ff = layer+'0.', layer+'1.'
        h = F.layer_norm(x, (768,), weights[attn+'norm.learned_gamma'], beta)
        q = heads(F.linear(h, weights[attn+'to_q.weight']))
        k, v = map(heads, F.linear(h, weights[attn+'to_kv.weight']).chunk(2, dim=-1))
        q = F.normalize(q, dim=-1) * weights[attn+'q_scale']
        k = F.normalize(k, dim=-1) * weights[attn+'k_scale']
        scores = torch.einsum('bhid,bhjd->bhij', q, k) * 8
        aggregate = torch.einsum('bhij,bhjd->bhid', scores.softmax(dim=-1), v)
        x = F.linear(aggregate.transpose(1, 2).reshape(1, -1, 512), weights[attn+'to_out.0.weight']) + x
        h = F.layer_norm(x, (768,), weights[ff+'0.learned_gamma'], beta)
        value, gate = F.linear(h, weights[ff+'1.weight']).chunk(2, dim=-1)
        x = F.linear(F.gelu(gate) * value, weights[ff+'4.weight']) + x
    vector = F.linear(x.mean(dim=-2), weights['mulan.text_to_latents.weight'], weights['mulan.text_to_latents.bias'])
    return F.normalize(vector, dim=-1)


def prefetch(root):
    """Overlap cold page reads with torch startup. All hints are optional.

    In this verified torch archive, storage 529 is the sparse token table.
    Only 530..801 contain dense text parameters. Skip audio and the token
    table. Bound the number of in-flight chunks and retain no Python copies.
    """
    import importlib.util
    import time
    import zipfile
    from concurrent.futures import ThreadPoolExecutor
    from pathlib import Path

    if hashlib.sha256((root/'manifest.json').read_bytes()).hexdigest() != MANIFEST:
        return
    start = time.monotonic()

    def touch(fd, start, size):
        try:
            os.pread(fd, size, start)
        except OSError:
            pass  # The ordinary verified loader still handles the real read.

    def schedule(pool, stream, start, length):
        chunk = 512 * 1024
        for offset in range(0, length, chunk):
            pool.submit(touch, stream.fileno(), start + offset, min(chunk, length - offset))

    with (root/'mulan/pytorch_model.bin').open('rb') as model, zipfile.ZipFile(model) as archive:
        # Keep the descriptor open until every read completes. The package's
        # native library also faults in serially during a cold Python import.
        torch_lib = Path(importlib.util.find_spec('torch').origin).parent/'lib/libtorch_cpu.so'
        from contextlib import ExitStack
        with ExitStack() as files, ThreadPoolExecutor(max_workers=24) as pool:
            if torch_lib.is_file():
                native = files.enter_context(torch_lib.open('rb'))
                schedule(pool, native, 0, torch_lib.stat().st_size)
            for index in range(530, 802):
                item = archive.getinfo('pytorch_model/data/'+str(index))
                if item.file_size >= 65536:
                    schedule(pool, model, item.header_offset, item.file_size)
            import torch  # noqa: F401  (the original cache code imports it on a miss)
    print('playlist_prefetch_ms', round((time.monotonic() - start) * 1000))

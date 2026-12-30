# Build from repository root with a Linux/x86-64 builder. Only code and locks
# are included. Mount the verified read-only model bundle at /opt/resonant/models.
FROM ubuntu:22.04
WORKDIR /opt/resonant
ENV DEBIAN_FRONTEND=noninteractive PIP_DISABLE_PIP_VERSION_CHECK=1 UV_PYTHON_INSTALL_DIR=/opt/resonant/python
RUN apt-get update && apt-get install -y --no-install-recommends python3.10-venv python3-dev build-essential git ffmpeg=7:4.4.2-0ubuntu0.22.04.1 libsndfile1 libgomp1 ca-certificates
COPY deploy/analysis/sections.lock deploy/analysis/playlist.lock deploy/first-release/requirements-build.lock deploy/first-release/requirements-cpu.lock ./
RUN python3.10 -m venv sections && sections/bin/pip install pip==24.0 setuptools==69.5.1 wheel==0.43.0 Cython==0.29.37 numpy==1.23.5 hatchling==1.25.0 && \
    sections/bin/pip install torch==2.0.0+cpu torchaudio==2.0.1+cpu --index-url https://download.pytorch.org/whl/cpu && \
    grep '^natten @ ' sections.lock > natten.lock && sections/bin/pip install -r natten.lock && \
    sections/bin/pip install --no-build-isolation -r sections.lock && sections/bin/pip check && \
    sections/bin/python -c 'import torch, allin1; from natten.functional import natten1dqkrpb; assert not torch.cuda.is_available()'
RUN python3.10 -m venv tools && tools/bin/pip install uv==0.10.8 && \
    tools/bin/uv python install 3.12.10 && tools/bin/uv venv --python 3.12.10 --seed piq
COPY packages/prompt-to-playlist/pyproject.toml packages/prompt-to-playlist/README.md ./
COPY packages/prompt-to-playlist/src/prompt_to_playlist src/prompt_to_playlist
RUN piq/bin/pip install -r requirements-build.lock && piq/bin/pip install --no-deps -r requirements-cpu.lock && \
    piq/bin/pip install --no-deps --no-build-isolation -r playlist.lock && piq/bin/pip install --no-deps . && \
    piq/bin/python -c 'import torch, torchaudio, torchvision, essentia.standard, beat_this, muq, transformers, soundfile; assert not torch.cuda.is_available()'
COPY deploy/serverless/requirements-aws.lock ./
RUN grep -E '^(boto3|botocore|jmespath|s3transfer)==' requirements-aws.lock > adapter.lock && \
    piq/bin/pip install --no-deps -r adapter.lock && piq/bin/python -c 'import boto3, s3transfer'
COPY deploy/analysis/*.py deploy/analysis/estimators.json deploy/analysis/
USER 65534:65534
ENTRYPOINT ["/opt/resonant/piq/bin/python", "-m", "deploy.analysis.agent"]

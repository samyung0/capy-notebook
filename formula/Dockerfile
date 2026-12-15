FROM python:3.12.16-slim-bookworm@sha256:935c3c5b12357a7e10caa9c1e6ca5692344d97cf229832ef584be2cec9fc03df
# OS packages take their repository's security fixes at build. The date keys the
# layer cache: bump it when the daily image scan flags a fixed advisory
# (openwiki/deployment-runbook.md, Image scan).
ARG OS_PACKAGES=2026-12-15
RUN apt-get update && apt-get upgrade -y && rm -rf /var/lib/apt/lists/*
WORKDIR /app
ENV PYTHONDONTWRITEBYTECODE=1 PYTHONUNBUFFERED=1 OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 TOKENIZERS_PARALLELISM=false
COPY formula/requirements.txt .
# The wheel declares GUI OpenCV. The lock supplies headless OpenCV and all
# runtime dependencies. The SDK constructs its three sessions without a
# thread argument, so pin the constructor default in this isolated image.
RUN pip install --no-cache-dir --require-hashes -r requirements.txt && \
    echo 'rapid-latex-ocr==0.0.9 --hash=sha256:241c51047618c2bf90d94165499f8afcb75b0057dd5623337a833fefa4ea8fb4' > wheel.txt && pip install --no-cache-dir --no-deps --require-hashes -r wheel.txt
WORKDIR /opt/models
ADD --checksum=sha256:bd695497bf1b22279b7626f5916c79226e1e244c84355f8da7edfd2d921d0072 https://github.com/RapidAI/RapidLaTeXOCR/releases/download/v0.0.0/decoder.onnx .
ADD --checksum=sha256:01bf5dc25539ca0cd5b1bd29296ea495977a6ba5f629dc4178277809d26e5e7d https://github.com/RapidAI/RapidLaTeXOCR/releases/download/v0.0.0/encoder.onnx .
ADD --checksum=sha256:e0b075c39700f64d50400f39c8fc186bbb3b5d84d31864008313f376603aca9d https://github.com/RapidAI/RapidLaTeXOCR/releases/download/v0.0.0/image_resizer.onnx .
ADD --checksum=sha256:1dc27b18d6a518d0d5ff3f4bb7bd98521fe80ad39e5b2a246d4109f1bb9d5019 https://github.com/RapidAI/RapidLaTeXOCR/releases/download/v0.0.0/tokenizer.json .
RUN chmod 644 * && file=/usr/local/lib/python3.12/site-packages/rapid_latex_ocr/utils_load.py && \
    grep -q 'num_threads: int = -1' "$file" && sed -i 's/num_threads: int = -1/num_threads: int = 1/' "$file"
WORKDIR /app
COPY formula/app.py .
USER 10004:10001
RUN python -c 'from app import load; load()'
CMD ["uvicorn","app:app","--uds","/run/capy-formula/ocr.sock","--no-access-log","--no-server-header"]

# syntax=docker/dockerfile:1.7

FROM node:22-bookworm-slim AS web-build

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund

COPY app ./app
COPY build ./build
COPY public ./public
COPY worker ./worker
COPY .openai ./.openai
COPY next.config.ts postcss.config.mjs tsconfig.json vite.config.ts ./
RUN npm run build


FROM node:22-bookworm-slim AS runtime

ARG MOSS_TTS_REF=31f42ba

RUN apt-get update \
    && apt-get install -y --no-install-recommends python3 python3-pip git curl libgomp1 ca-certificates \
    && rm -rf /var/lib/apt/lists/*

RUN git clone --filter=blob:none https://github.com/OpenMOSS/MOSS-TTS-Nano.git /opt/moss \
    && git -C /opt/moss checkout "${MOSS_TTS_REF}"

COPY integration/onnx-runtime-no-torch.patch /tmp/onnx-runtime-no-torch.patch
RUN git -C /opt/moss apply /tmp/onnx-runtime-no-torch.patch

WORKDIR /app
COPY integration/requirements-onnx-web.txt /tmp/requirements-onnx-web.txt
RUN python3 -m pip install --break-system-packages --no-cache-dir -r /tmp/requirements-onnx-web.txt

COPY --from=web-build /app /app
COPY integration ./integration
COPY docker/start-container.sh /usr/local/bin/start-moss-stream
RUN chmod +x /usr/local/bin/start-moss-stream \
    && mkdir -p /opt/moss/models /opt/moss/generated_audio

ENV NODE_ENV=production \
    PORT=3000 \
    MOSS_TTS_NANO_ROOT=/opt/moss \
    HF_HOME=/opt/moss/.cache/huggingface \
    PYTHONUNBUFFERED=1

EXPOSE 3000 18083
VOLUME ["/opt/moss/models", "/opt/moss/.cache/huggingface", "/opt/moss/generated_audio"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=5 \
  CMD curl -fsS http://127.0.0.1:3000/ >/dev/null || exit 1

ENTRYPOINT ["/usr/local/bin/start-moss-stream"]

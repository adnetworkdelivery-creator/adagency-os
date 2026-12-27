# AD Network Social Studio: API + web app + job worker (same image; the worker runs `npm run worker`).
FROM ubuntu:24.04 AS base
ARG NODE_VERSION=22.23.5
# FFmpeg for media and renders, DejaVu as the fallback video font, curl/bzip2 for `npm run models` and models:audio.
RUN apt-get update && apt-get install -y --no-install-recommends ffmpeg fonts-dejavu-core curl bzip2 xz-utils ca-certificates tini \
  && rm -rf /var/lib/apt/lists/*
# Node from nodejs.org for this CPU (x64 or arm64, e.g. free ARM cloud servers), checked against its published SHA-256.
RUN cd /tmp && f=node-v$NODE_VERSION-linux-$(dpkg --print-architecture | sed s/amd64/x64/).tar.xz \
  && curl -fsSLO https://nodejs.org/dist/v$NODE_VERSION/$f && curl -fsSL https://nodejs.org/dist/v$NODE_VERSION/SHASUMS256.txt | grep " $f\$" | sha256sum -c - \
  && tar -xJf $f -C /usr/local --strip-components=1 --exclude='*.md' --exclude=LICENSE && rm $f && node -v

FROM base AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY . .
RUN npm run build && npm prune --omit=dev

FROM base
RUN useradd -m -u 1001 app
WORKDIR /app
COPY --from=build --chown=app:app /app /app
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3000 UPLOAD_DIR=/data/uploads FONT_DIR=/data/fonts SPEECH_MODELS_DIR=/app/models CUTOUT_MODEL=/app/models/isnet-general-use.onnx
RUN mkdir -p /data/uploads /data/fonts /app/models && chown -R app:app /data /app/models
USER app
EXPOSE 3000
HEALTHCHECK --interval=30s --timeout=5s --retries=3 CMD node -e "fetch('http://127.0.0.1:'+process.env.PORT+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["npm", "start"]

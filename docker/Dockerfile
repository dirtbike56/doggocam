# Build the web app and the (fully bundled) server, ship both in one image.
FROM node:24-trixie-slim AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
ENV ONNXRUNTIME_NODE_INSTALL=skip
RUN corepack enable
WORKDIR /repo

COPY pnpm-workspace.yaml pnpm-lock.yaml package.json ./
COPY apps/server/package.json apps/server/
COPY apps/web/package.json apps/web/
COPY packages/shared/package.json packages/shared/
COPY packages/detection/package.json packages/detection/
RUN pnpm install --frozen-lockfile && pnpm --filter @babymon/server rebuild onnxruntime-node

COPY . .
RUN pnpm -r build
RUN pnpm --filter @babymon/server --prod deploy --legacy /prod/server

FROM node:24-trixie-slim
RUN apt-get update \
    && apt-get install -y --no-install-recommends ffmpeg \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production \
    PORT=8080 \
    PUBLIC_DIR=/app/web \
    DATABASE_PATH=/data/doggocam.sqlite \
    RECORDINGS_DIR=/recordings \
    YAMNET_MODEL_PATH=/app/models/yamnet.fp16.onnx
WORKDIR /app
COPY --from=build /repo/apps/server/dist ./server-dist
COPY --from=build /repo/apps/web/dist web
COPY --from=build /prod/server/node_modules ./node_modules
COPY --from=build /repo/models/yamnet.fp16.onnx models/yamnet.fp16.onnx
RUN mkdir /data && chown node:node /data
RUN mkdir /recordings && chown node:node /recordings
VOLUME ["/data", "/recordings"]
EXPOSE 8080
USER node
HEALTHCHECK --interval=30s --timeout=3s \
  CMD node -e "fetch('http://127.0.0.1:8080/healthz').then(r => process.exit(r.ok ? 0 : 1)).catch(() => process.exit(1))"
CMD ["node", "server-dist/index.js"]

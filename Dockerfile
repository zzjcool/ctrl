# syntax=docker/dockerfile:1.7
FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS build

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci

COPY tsconfig.json tsconfig.build.json ./
COPY scripts ./scripts
COPY src ./src

ARG CTRL_BUILD_SHA=
ARG SOURCE_DATE_EPOCH=
RUN npm run build \
  && npm prune --omit=dev

FROM node:22.22.3-bookworm-slim@sha256:e21fc383b50d5347dc7a9f1cae45b8f4e2f0d39f7ade28e4eef7d2934522b752 AS runtime

ENV NODE_ENV=production \
    HOME=/home/node \
    TZ=Asia/Shanghai \
    CTRL_DATA_DIR=/data \
    CTRL_WORKSPACE=/workspace \
    CTRL_AGENT=main \
    CTRL_PORT=7333 \
    CTRL_BIND_HOST=0.0.0.0 \
    CTRL_CONTAINER=1 \
    PI_OFFLINE=1

RUN apt-get update \
  && apt-get install -y --no-install-recommends \
    bash \
    ca-certificates \
    curl \
    fd-find \
    git \
    gzip \
    python3 \
    ripgrep \
    tar \
    tini \
  && rm -rf /var/lib/apt/lists/*

WORKDIR /app

COPY --from=build /app/package.json ./package.json
COPY --from=build /app/dist ./dist
COPY --from=build /app/node_modules ./node_modules
COPY docker/entrypoint.sh /usr/local/bin/ctrl-entrypoint.sh
COPY docker/healthcheck.sh /usr/local/bin/ctrl-healthcheck.sh
RUN chmod 755 /usr/local/bin/ctrl-entrypoint.sh /usr/local/bin/ctrl-healthcheck.sh \
  && ln -s /usr/local/bin/ctrl-entrypoint.sh /usr/local/bin/ctrl \
  && mkdir -p /data /workspace \
  && chown -R node:node /data /workspace \
  && chmod 700 /data

USER node

WORKDIR /workspace

VOLUME ["/data"]
EXPOSE 7333
STOPSIGNAL SIGTERM

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["/usr/local/bin/ctrl-healthcheck.sh"]

ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ctrl-entrypoint.sh"]

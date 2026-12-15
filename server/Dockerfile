# Family Stories (videolegacy) server image.
#
# Runtime pins (currency sweep 2026-12-14, rows in the plan's provenance
# table):
#   - base image: node:26-slim (Node 26 "Lithium" Active LTS; currently
#     Node v26.15.0 on Debian 13 trixie)
#   - ffmpeg: Debian trixie distro package (currently 7.1.6-0+deb13u1;
#     includes libx264 + aac)
#   - rclone: Debian trixie distro package (currently 1.60.1+dfsg-4,
#     reports v1.60.1-DEV)
#   - nice / ionice (coreutils / util-linux) are required by the
#     pipeline's laptop-politeness ffmpeg wrapper (§6.8).
#
# Build context is the repository root: `docker build -f server/Dockerfile .`
# The image keeps the repository's relative layout: /app/dist/server/src/http.js
# resolves WEB_ROOT as ../../../web -> /app/web (web/index.html,
# recorder.js, upload-queue.js) so the module-relative static lookup works
# unchanged in production.
FROM node:26-slim AS build
ARG DEBIAN_FRONTEND=noninteractive
WORKDIR /app

# Native deps (better-sqlite3) may compile from source if no prebuild
# matches the Node 26 ABI; build toolchain stays in this stage only.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates python3 make g++ \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund --no-update-notifier

COPY tsconfig.json ./
COPY server ./server
RUN npm run build && npm prune --omit=dev --no-audit --no-fund --no-update-notifier

FROM node:26-slim AS runtime
ARG DEBIAN_FRONTEND=noninteractive
WORKDIR /app

# ffmpeg + rclone come from the distro (task pin); ca-certificates is for
# rclone's HTTPS to Google Drive; util-linux provides ionice explicitly.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl ffmpeg rclone util-linux \
 && rm -rf /var/lib/apt/lists/*

ENV NODE_ENV=production \
    DATA_DIR=/data \
    DB_PATH=/db/videolegacy.db \
    RCLONE_CONFIG=/db/rclone.conf

COPY --from=build /app/package.json /app/package-lock.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist/server/src ./dist/server/src
COPY web/index.html web/recorder.js web/upload-queue.js ./web/

# Node's image already ships the unprivileged `node` user; own the app and
# the two mount points so the named volumes initialize writable by node.
RUN mkdir -p /data /db && chown -R node:node /app /data /db
USER node

EXPOSE 8080 8081

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD curl -fsS http://127.0.0.1:8080/api/health >/dev/null || exit 1

CMD ["node", "dist/server/src/index.js"]

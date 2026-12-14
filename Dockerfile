# Motion Studio server: the multi-user platform and every program it runs (git, FFmpeg, Chrome for Testing, whisper-cli,
# Claude Code, bubblewrap, socat), in one image.
#   docker build -t motion-studio .
#   docker build --build-arg MS_VERSION=0.2.0 -t motion-studio:0.2.0 .
# The data (database, workspaces, Whisper models) lives in the /data volume. See docs/self-hosting.md.

# Builds with BuildKit or the classic builder. Pinned versions (also in docs/self-hosting.md):
ARG NODE_IMAGE=node:24-bookworm-slim
# The phase 4 gates passed with it (decision 2128).
ARG CLAUDE_CODE_VERSION=2.1.341
ARG WHISPER_CPP_VERSION=v1.9.6
# The commit that tag names (the clone is checked against it, so a moved tag fails the build).
ARG WHISPER_CPP_COMMIT=96ec4d9823e9d0211944172da35f9f29134af990
# chrome-headless-shell, the Chrome for Testing build the core renders with (linux64 and linux-arm64).
ARG CHROME_VERSION=159.0.8154.59
# SHA-256 of that version's chrome-headless-shell zip, per platform (a different download fails the build).
ARG CHROME_SHA256_LINUX64=175781202ddace36fc99c5f7ea3d610bb43a6e0bebe318ac61fd4480b0d3f693
ARG CHROME_SHA256_LINUX_ARM64=d5ab64c278bdc6902aa45101a5b35901436e6f1334c4792a5272a1f1976f1359

# ---- build: the composition runtime and the web UI ----
FROM ${NODE_IMAGE} AS build
ENV ELECTRON_SKIP_BINARY_DOWNLOAD=1
RUN corepack enable
WORKDIR /src
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages/composition-runtime/package.json packages/composition-runtime/
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/mcp-studio/package.json packages/mcp-studio/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
COPY apps/cli/package.json apps/cli/
COPY apps/desktop/package.json apps/desktop/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm build

# ---- app: the server's sources with their production dependencies, at the paths the core resolves ----
FROM ${NODE_IMAGE} AS app
ARG MS_VERSION=
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.base.json ./
COPY packages/composition-runtime/package.json packages/composition-runtime/
COPY packages/core/package.json packages/core/
COPY packages/mcp/package.json packages/mcp/
COPY packages/mcp-studio/package.json packages/mcp-studio/
COPY packages/shared/package.json packages/shared/
COPY packages/web/package.json packages/web/
COPY apps/cli/package.json apps/cli/
COPY apps/desktop/package.json apps/desktop/
RUN pnpm install --frozen-lockfile --prod --filter "@motion-studio/core..."
COPY packages/core/tsconfig.json packages/core/
COPY packages/core/src packages/core/src
COPY packages/shared/tsconfig.json packages/shared/
COPY packages/shared/src packages/shared/src
COPY packages/composition-runtime/src packages/composition-runtime/src
COPY --from=build /src/packages/composition-runtime/dist packages/composition-runtime/dist
COPY packages/mcp-studio/src packages/mcp-studio/src
COPY --from=build /src/packages/web/dist packages/web/dist
COPY deploy/docker/healthcheck.mjs deploy/docker/
# `/api/server-info` answers the root package.json's version: MS_VERSION, when given, is written into it.
RUN if [ -n "$MS_VERSION" ]; then \
      node -e 'const f="package.json",fs=require("fs"),p=JSON.parse(fs.readFileSync(f));p.version=process.argv[1];fs.writeFileSync(f,JSON.stringify(p,null,2)+"\n")' "$MS_VERSION"; \
    fi

# ---- whisper: whisper-cli from whisper.cpp, built for any CPU of the architecture (no model: Admin installs them in /data) ----
FROM ${NODE_IMAGE} AS whisper
ARG WHISPER_CPP_VERSION
ARG WHISPER_CPP_COMMIT
RUN apt-get update \
 && apt-get install -y --no-install-recommends build-essential cmake git ca-certificates \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    git clone --depth 1 --branch "${WHISPER_CPP_VERSION}" https://github.com/ggml-org/whisper.cpp /whisper.cpp; \
    commit="$(git -C /whisper.cpp rev-parse HEAD)"; \
    [ "$commit" = "${WHISPER_CPP_COMMIT}" ] || { echo "whisper.cpp ${WHISPER_CPP_VERSION} is $commit, not ${WHISPER_CPP_COMMIT}" >&2; exit 1; }
WORKDIR /whisper.cpp
RUN cmake -B build -DCMAKE_BUILD_TYPE=Release -DBUILD_SHARED_LIBS=OFF -DGGML_NATIVE=OFF -DWHISPER_BUILD_TESTS=OFF -DWHISPER_BUILD_SERVER=OFF \
 && cmake --build build -j"$(nproc)" --target whisper-cli \
 && install -m 755 build/bin/whisper-cli /usr/local/bin/whisper-cli

# ---- chrome: Chrome for Testing (chrome-headless-shell) at the pinned version, in /opt/chrome ----
FROM ${NODE_IMAGE} AS chrome
ARG CHROME_VERSION
ARG CHROME_SHA256_LINUX64
ARG CHROME_SHA256_LINUX_ARM64
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates curl unzip \
 && rm -rf /var/lib/apt/lists/*
RUN set -eu; \
    arch="$(dpkg --print-architecture)"; \
    case "$arch" in \
      amd64) platform=linux64 sha="${CHROME_SHA256_LINUX64}" ;; \
      arm64) platform=linux-arm64 sha="${CHROME_SHA256_LINUX_ARM64}" ;; \
      *) echo "no Chrome for Testing for $arch" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/chrome.zip "https://storage.googleapis.com/chrome-for-testing-public/${CHROME_VERSION}/${platform}/chrome-headless-shell-${platform}.zip"; \
    echo "${sha}  /tmp/chrome.zip" | sha256sum -c -; \
    unzip -q /tmp/chrome.zip -d /tmp/chrome; \
    mv "/tmp/chrome/chrome-headless-shell-${platform}" /opt/chrome; \
    rm -rf /tmp/chrome /tmp/chrome.zip

# ---- server: the server (the `runtime` target below is this stage) ----
FROM ${NODE_IMAGE} AS server
ARG CLAUDE_CODE_VERSION
# The programs the server runs, the system libraries of chrome-headless-shell, fonts for the renders, libgomp for whisper-cli.
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates git ffmpeg bubblewrap socat tzdata libgomp1 \
      libnss3 libnspr4 libdbus-1-3 libatk1.0-0 libatk-bridge2.0-0 libatspi2.0-0 libcups2 libdrm2 libxkbcommon0 \
      libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libasound2 libpango-1.0-0 libcairo2 libx11-6 libxcb1 \
      libxext6 libexpat1 libglib2.0-0 \
      fonts-liberation fonts-noto-color-emoji \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --no-audit --no-fund --loglevel=error "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
 && npm cache clean --force
COPY --from=chrome /opt/chrome /opt/chrome
COPY --from=whisper /usr/local/bin/whisper-cli /usr/local/bin/whisper-cli
# Every library of the browser and of whisper-cli is there (a missing one fails the build, not a render).
RUN ! ldd /opt/chrome/chrome-headless-shell /usr/local/bin/whisper-cli | grep 'not found'
COPY --from=app /app /app
RUN mkdir -p /data && chown node:node /data && chmod 700 /data
# CHROME_PATH: the core's Chrome lookup (render/system-chrome.ts) takes it first. Claude Code stays at the pinned version.
ENV NODE_ENV=production \
    DATA_DIR=/data \
    PORT=4400 \
    CHROME_PATH=/opt/chrome/chrome-headless-shell \
    DISABLE_AUTOUPDATER=1
USER node
WORKDIR /app/packages/core
VOLUME ["/data"]
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 CMD ["node", "/app/deploy/docker/healthcheck.mjs"]
# node is PID 1 and handles SIGTERM itself (server.ts closes the server, flushing the bucket); tsx is a loader, not a
# wrapper process. The programs it starts are reaped by the init of compose (`init: true`).
CMD ["node", "--disable-warning=ExperimentalWarning", "--import", "tsx", "src/platform/server.ts"]

# ---- gates: the server image plus the repository with its dev dependencies and tests (scripts/linux-gates.sh) ----
# The phase 4 isolation gates (G1-G4) run here on Linux, with the same programs, user and paths as the server.
FROM server AS gates
USER root
ENV COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack prepare pnpm@10.9.0 --activate && chmod -R a+rX /opt/corepack
COPY --from=build --chown=node:node /src /repo
USER node
WORKDIR /repo
ENV NODE_ENV=test
CMD ["pnpm", "vitest", "run", "packages/core/test/platform-agent-isolation.test.ts", "packages/core/test/sandbox.test.ts"]

# ---- runtime: the server (the default target, kept last) ----
FROM server AS runtime

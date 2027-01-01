# =============================================================================
# Dockerfile — Next.js Web (@smk/web)
# Build context: repo root (karena butuh workspace packages/)
# output: 'standalone' sudah dikonfigurasi di next.config.js
# =============================================================================

# Build native Next.js dependencies for glibc, matching the Fedora runner.
FROM node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298 AS node-base
FROM node-base AS builder
RUN apt-get update && apt-get upgrade -y --no-install-recommends \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1

# Copy root manifests
COPY package.json package-lock.json turbo.json ./

# Copy workspace packages (dependency @smk/auth, @smk/logger, @smk/types)
COPY packages/ ./packages/

# Copy Web app
COPY apps/web/ ./apps/web/

# Install semua workspace dependencies dari root
RUN npm ci

# ─── Step 1: Build workspace packages ────────────────────────────────────────
# Next.js `transpilePackages` compile source TS, tapi TypeScript type-checker
# tetap butuh "types": "./dist/index.d.ts" — harus ada sebelum next build.
RUN cd packages/types  && npx tsc --project tsconfig.json
RUN cd packages/logger && npx tsc --project tsconfig.json
RUN cd packages/auth   && npx tsc --project tsconfig.json

# ─── Step 2: Build Next.js ───────────────────────────────────────────────────
# API_URL baked into rewrites destination at build-time (Next.js standalone freezes
# routes-manifest.json). Default: Docker internal service name. Override via
# --build-arg API_URL=http://localhost:3001 for local Docker builds.
ARG API_URL=http://api:3001
ENV API_URL=${API_URL}
ARG NEXT_DEPLOYMENT_ID=
ENV NEXT_DEPLOYMENT_ID=${NEXT_DEPLOYMENT_ID}
ARG NEXT_PUBLIC_VAPID_PUBLIC_KEY=
ENV NEXT_PUBLIC_VAPID_PUBLIC_KEY=${NEXT_PUBLIC_VAPID_PUBLIC_KEY}

RUN npm run build --workspace @smk/web

# =============================================================================
# Production image — Next.js standalone mode
# =============================================================================

FROM registry.fedoraproject.org/fedora-minimal:45@sha256:69af941078383c7d95c2ae0cbf3e8505d4769e5824d29a17ab05ae5163028d72 AS runner

# Use the signed, fixed headless and common RPMs verified by the renderer probe.
RUN set -eu; \
    if command -v microdnf >/dev/null; then pm=microdnf; \
    elif command -v dnf5 >/dev/null; then pm=dnf5; \
    else pm=dnf; fi; \
    "$pm" -y --setopt=gpgcheck=1 --setopt=install_weak_deps=0 upgrade; \
    "$pm" -y --setopt=gpgcheck=1 --setopt=install_weak_deps=0 install \
      chromium-headless-159.0.8154.112-1.fc45 \
      chromium-common-159.0.8154.112-1.fc45 \
      dejavu-sans-fonts dejavu-serif-fonts dejavu-sans-mono-fonts \
      libstdc++ shadow-utils ca-certificates; \
    "$pm" clean all; \
    test "$(rpm -q --qf '%{VERSION}-%{RELEASE}' chromium-headless)" = '159.0.8154.112-1.fc45'; \
    test "$(rpm -q --qf '%{VERSION}-%{RELEASE}' chromium-common)" = '159.0.8154.112-1.fc45'; \
    test -x /usr/lib64/chromium-browser/headless_shell; \
    ln -s /usr/lib64/chromium-browser/headless_shell /usr/bin/chromium; \
    useradd -u 1000 -m -s /bin/sh node

# Reuse the exact official glibc Node distribution tested in the private probe.
COPY --from=node-base /usr/local/bin/node /usr/local/bin/node
COPY --from=node-base /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/npm
RUN ln -s ../lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
    && ln -s ../lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx \
    && test "$(node --version)" = 'v22.24.0'

# Upgrade the runtime npm bundle to remove vulnerable bundled packages.
RUN npm pack npm@12.2.3 --ignore-scripts --silent --pack-destination /tmp \
    && echo "a2f98d4517bbe89bdca7513a88e78f43a1fd66be1730eaea81f69e18d86d46f3f75d29762e8fdaf42d4de7f8d194b2ebb2a09e9bfa268067591e96796baca7d5  /tmp/npm-12.2.3.tgz" | sha512sum -c - \
    && npm install --global /tmp/npm-12.2.3.tgz --ignore-scripts --no-audit --no-fund \
    && rm /tmp/npm-12.2.3.tgz \
    && npm cache clean --force \
    && test "$(npm --version)" = "12.2.3"
WORKDIR /app

ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1

# Standalone build sudah include semua dependencies yang dibutuhkan
COPY --from=builder /app/apps/web/.next/standalone ./
COPY --from=builder /app/apps/web/.next/static ./apps/web/.next/static
# public/ mungkin kosong (hanya .gitkeep) — mkdir -p agar COPY tidak fail
RUN mkdir -p ./apps/web/public
COPY --from=builder /app/apps/web/public ./apps/web/public

# Next.js writes its cache at runtime. Report exports persist in a private volume.
RUN mkdir -p /app/apps/web/.next/cache /var/lib/diis-report-exports \
    && chown node:node /app/apps/web/.next/cache /var/lib/diis-report-exports \
    && chmod 0700 /var/lib/diis-report-exports \
    && chmod -R a+rX,go-w /app/apps/web/public
USER node
RUN /usr/bin/chromium --version | grep -F "Chromium 159.0.8154.112"
# Check public assets as the actual runtime user, including a private checkout's modes.
RUN node -e 'const fs = require("node:fs"); const path = require("node:path"); const base = "/app/apps/web/public"; for (const file of fs.readdirSync(base, { recursive: true })) fs.accessSync(path.join(base, file), fs.constants.R_OK);'

EXPOSE 3000

# Next.js standalone entry point
CMD ["node", "apps/web/server.js"]

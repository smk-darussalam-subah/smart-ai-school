# =============================================================================
# Dockerfile — Next.js Web (@smk/web)
# Build context: repo root (karena butuh workspace packages/)
# output: 'standalone' sudah dikonfigurasi di next.config.js
# =============================================================================

FROM node:20-alpine AS builder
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

FROM node:20-alpine AS runner
RUN apk add --no-cache chromium font-dejavu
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
# Check public assets as the actual runtime user, including a private checkout's modes.
RUN node -e 'const fs = require("node:fs"); const path = require("node:path"); const base = "/app/apps/web/public"; for (const file of fs.readdirSync(base, { recursive: true })) fs.accessSync(path.join(base, file), fs.constants.R_OK);'

EXPOSE 3000

# Next.js standalone entry point
CMD ["node", "apps/web/server.js"]

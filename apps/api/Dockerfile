# =============================================================================
# Dockerfile — NestJS API (@smk/api)
# Build context: repo root (karena butuh workspace packages/)
# =============================================================================

FROM node:22.24.0-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS builder
WORKDIR /app

# OpenSSL diperlukan di builder agar prisma generate menghasilkan
# binary linux-musl-openssl-3.0.x (bukan default linux-musl yang butuh 1.1.x).
# Alpine 3.19+ pakai OpenSSL 3.x — harus konsisten antara builder dan runner.
RUN apk upgrade --no-cache && apk add --no-cache openssl openssl-dev

# Copy root manifests
COPY package.json package-lock.json turbo.json ./

# Copy workspace packages (dependency @smk/auth, @smk/logger, dll)
COPY packages/ ./packages/

# Copy API app
COPY apps/api/ ./apps/api/
COPY scripts/verify-dependency-graph.cjs ./scripts/verify-dependency-graph.cjs

# Install semua workspace dependencies dari root
RUN npm ci
RUN node scripts/verify-dependency-graph.cjs

# ─── Step 1: Build workspace packages dalam urutan dependency ─────────────────
# Packages memiliki "main": "./dist/index.js" — harus dikompilasi dulu
# sebelum TypeScript di apps/api bisa me-resolve import-nya.
RUN cd packages/types  && npx tsc --project tsconfig.json
RUN cd packages/logger && npx tsc --project tsconfig.json
RUN cd packages/auth   && npx tsc --project tsconfig.json

# ─── Step 2: Generate Prisma client ──────────────────────────────────────────
# prisma generate membaca schema.prisma dan menghasilkan @prisma/client types.
# Tidak butuh koneksi DB — hanya baca file schema.
RUN cd packages/database && npx prisma generate

# ─── Step 3: Build NestJS API ────────────────────────────────────────────────
RUN cd apps/api && npx nest build

# Pastikan apps/api/node_modules ada (meski kosong) agar COPY di runner tidak fail.
# npm workspaces bisa saja menaruh beberapa package di sini (tidak di-hoist ke root).
RUN mkdir -p /app/apps/api/node_modules

# =============================================================================
# Production image — minimal, tanpa devDependencies
# =============================================================================

FROM node:22.24.0-alpine3.25@sha256:83d923b3c7447fd998cbada9d918d67f64efc7375a104f4ce681f0e8cd496400 AS runner
WORKDIR /app

# OpenSSL 3.x diperlukan untuk Prisma engine binary linux-musl-openssl-3.0.x.
# openssl-dev tidak perlu di runner (hanya header, tidak dibutuhkan runtime).
# curl diperlukan untuk Docker healthcheck (CMD-SHELL: curl -f http://localhost:3001/health).
RUN apk upgrade --no-cache && apk add --no-cache openssl curl

# Upgrade the runtime npm bundle to remove vulnerable bundled packages.
RUN npm pack npm@12.2.3 --ignore-scripts --silent --pack-destination /tmp \
    && echo "a2f98d4517bbe89bdca7513a88e78f43a1fd66be1730eaea81f69e18d86d46f3f75d29762e8fdaf42d4de7f8d194b2ebb2a09e9bfa268067591e96796baca7d5  /tmp/npm-12.2.3.tgz" | sha512sum -c - \
    && npm install --global /tmp/npm-12.2.3.tgz --ignore-scripts --no-audit --no-fund \
    && rm /tmp/npm-12.2.3.tgz \
    && npm cache clean --force \
    && test "$(npm --version)" = "12.2.3"

ENV NODE_ENV=production

# Copy build output
COPY --from=builder /app/apps/api/dist ./apps/api/dist

# Copy node_modules (workspace node_modules ada di root)
COPY --from=builder /app/node_modules ./node_modules

# Copy workspace-specific node_modules untuk apps/api.
# npm workspaces tidak selalu hoist semua package ke root — beberapa
# dependencies (misal @nestjs/platform-fastify) bisa ada di sini.
# mkdir -p di builder memastikan COPY tidak fail meski direktori kosong.
COPY --from=builder /app/apps/api/node_modules ./apps/api/node_modules

# Copy packages (dist/ sudah ada karena di-build di tahap builder)
# node_modules/@smk/* symlink → /app/packages/*/dist/index.js
COPY --from=builder /app/packages ./packages

# Copy package.json untuk module resolution
COPY --from=builder /app/package.json ./package.json
COPY --from=builder /app/apps/api/package.json ./apps/api/package.json

EXPOSE 3001

# Startup script — handles migration + auto-baseline untuk existing DB.
# Copy dari repo root build context.
COPY apps/api/start.sh ./start.sh
RUN chmod +x ./start.sh

# start.sh:
#   1. prisma migrate deploy
#   2. Jika P3005 (existing schema, no history): baseline lalu deploy lagi
#   3. exec node apps/api/dist/main.js
CMD ["./start.sh"]
